import { createHash } from 'node:crypto'
import { newNumbersIn } from '../ai/facts.js'
import { callStructured, llmConfigured } from '../ai/llm.js'
import { countryByCode, regionInText, regionsInText } from '../fields/countries.js'
import { fieldByKey } from '../fields/registry.js'
import { wrongCurrency } from '../fields/salary.js'
import { fingerprintQuestion, jobFingerprint, namesCompany } from '../fields/text.js'
import { coerce } from '../plan/answers.js'
import type { Store } from '../store/types.js'
import type { ApplyQuestion } from '../types.js'
import { openQuestions, TOPICS, type Ask, type OpenQuestion, type Topic } from './openQuestions.js'
import { bankAnswer, saveFieldValue, saveWorkAuthorization, type Person } from './person.js'

/**
 * The applicant answers a group of questions in their own words, once; this
 * writes each form's answer from what they said:
 *
 *   - choice questions get the option that says what they said;
 *   - number boxes get the number;
 *   - written questions get a clear first-person version of their words;
 *   - nothing they didn't say: no new facts, and any number not in their
 *     words (or the question's own options) drops that answer (ai/facts.ts),
 *     as does a figure in another currency than the question asks for.
 *
 * Every answer is saved to each application asking it, and banked under the
 * question's fingerprint for every future form; an application with nothing
 * left to ask is ready to run again.
 *
 * And it is remembered about THEM, not just for that form:
 *   - lasting facts in their reply (degree, pay expectation, notice, where
 *     they can work and whether they need sponsorship there…) are saved to
 *     the profile and its per-country work-authorization rows, which every
 *     form is resolved from (learn + keepFacts);
 *   - every reply is kept, in their words, in the answer bank, for the
 *     deduction that answers questions worded differently
 *     (deduceFromTheirAnswers).
 */

/** Facts about themselves the applicant may state in the chat: saved where a form's answer is read from. Never EEO. */
export const FACT_KEYS = [
  'notice_period',
  'earliest_start_date',
  'desired_salary',
  'current_salary',
  'requires_sponsorship',
  'work_authorized',
  'citizenship',
  'country_of_residence',
  'current_location',
  'city',
  'willing_to_relocate',
  'onsite_ok',
  'managed_team',
  'has_bachelors',
  'highest_education',
  'weekend_availability',
  'non_compete',
  'phone',
  'linkedin_url',
  'github_url',
  'portfolio_url',
  'preferred_name',
  'pronouns',
  'referral_source',
  'contact_preference',
] as const

export type FactKey = (typeof FACT_KEYS)[number]

/** Profile fields a reply to the forms' questions may teach: their own lasting facts, never EEO. */
export const LEARNABLE_KEYS = [
  'notice_period',
  'earliest_start_date',
  // Not current_salary: "looking for around 70k" came back as both.
  'desired_salary',
  'has_bachelors',
  'highest_education',
  'citizenship',
  'country_of_residence',
  'city',
  'willing_to_relocate',
  'onsite_ok',
  'managed_team',
  'weekend_availability',
  'non_compete',
] as const

export interface RefineItem {
  ref: string
  question: string
  description?: string
  type: string
  options?: string[]
  company: string
  role: string
}

/** Lasting facts about the applicant read from their reply. */
export interface Learned {
  facts: Array<{ key: string; value: string; currency?: string | null }>
  workAuth: Array<{ country: string; authorized: boolean | null; needsSponsorship: boolean | null }>
}

/** The two model calls: their words into each form's answer, and the lasting facts in them. */
export interface WordsModel {
  /** Their words → an answer per item (null where the words don't answer it). */
  refine(reply: string, items: RefineItem[]): Promise<Record<string, string | null>>
  /** The lasting facts about them in their reply, read with the questions it answers. */
  learn?(reply: string, asked: Array<{ question: string; options?: string[] }>): Promise<Learned>
}

export interface WordsResult {
  ok: boolean
  /** What went where, per question. */
  filled: Array<{ question: string; company: string; answer: string }>
  /** Questions their words didn't answer (still open). */
  notCovered: Array<{ question: string; company: string; why: string }>
  /** Per application: still waiting on this many, or ready to run again. */
  applications: Array<{ id: string; company: string; role: string; left: number; movedOn: boolean }>
  /** What was saved about them for every future application. */
  remembered: string[]
  error?: string
}

const LEARN_SYSTEM = `A job applicant answered some application questions in their own words. Pull out the lasting facts about THEM that future application forms will ask, so they are never asked again.

Rules: follow all of them.
- Only facts about the applicant that hold for every application. Not their interest in one company, not who they know there, not a story or an essay.
- Only what they plainly said, read together with the question they were answering ("yes" to "Do you hold a Bachelor's Degree?" means they have a bachelor's). Never infer past it, never guess.
- facts: {key, value, currency}, key from the allowed list.
  - notice_period: days as a number ("2 weeks" → "14", "a month" → "30").
  - earliest_start_date: YYYY-MM-DD, only for a date they gave.
  - desired_salary: what they want to be paid, as a plain YEARLY number, with the currency code they gave (USD, EUR…), or currency null if they named none. A monthly or hourly figure: leave it out.
  - Each key once.
  - has_bachelors and other yes/no facts: "yes" or "no".
  - highest_education: one of High school, Associate's degree, Bachelor's degree, Master's degree, Doctorate.
  - citizenship, country_of_residence: country names.
  - Everything else in their words.
- work_authorization: one entry per country they spoke about, named by them or by the question they answered: authorized = can work there without a visa, needs_sponsorship = needs a visa sponsored to work there. null for what they didn't say. Never a country nobody named.
- Nothing about gender, race, ethnicity, veteran status, disability, age or health.
- Nothing lasting in what they said: empty lists.`

const LEARN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['facts', 'work_authorization'],
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'value', 'currency'],
        properties: { key: { type: 'string', enum: [...LEARNABLE_KEYS] }, value: { type: 'string' }, currency: { type: ['string', 'null'] } },
      },
    },
    work_authorization: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['country', 'authorized', 'needs_sponsorship'],
        properties: { country: { type: 'string' }, authorized: { type: ['boolean', 'null'] }, needs_sponsorship: { type: ['boolean', 'null'] } },
      },
    },
  },
}

const REFINE_SYSTEM = `You turn what a job applicant said, in their own words, into the answers for specific job-application questions.

Rules: follow all of them.
- Use ONLY what the applicant said (REPLY) and each question's own options. Never add facts, employers, projects, numbers, dates, durations, currencies or claims they did not state.
- Choice question (options given): answer with exactly one option, copied character for character, that says what they said, or null if their words don't settle it.
- Yes/no question: "Yes" or "No", or null if they didn't say.
- Number question: just the number they gave, in the unit the question asks. Never convert currencies or units yourself; if the question wants another currency or unit than they used, answer null.
- Written question: a clear, warm, first-person answer built from their words: tidy the grammar and order, keep every fact and nuance they gave, add nothing, no clichés, no headings; mention the company by name where it reads naturally. If their words don't address it, null.
- The same question can appear for several companies: answer each.
Return every ref.`

const REFINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answers'],
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'answer'],
        properties: { ref: { type: 'string' }, answer: { type: ['string', 'null'] } },
      },
    },
  },
}

/** The words model on the package's structured-output client (LLM_API_KEY). Null when no model is configured. */
export function structuredWordsModel(model?: string, fetchImpl?: typeof fetch): WordsModel | null {
  if (!llmConfigured()) return null
  const extra = { ...(model ? { model } : {}), ...(fetchImpl ? { fetchImpl } : {}) }
  return {
    async refine(reply, items) {
      const { output } = await callStructured<{ answers: Array<{ ref: string; answer: string | null }> }>({
        system: REFINE_SYSTEM,
        user: `REPLY (the applicant's own words):\n${reply}\n\nQUESTIONS:\n${JSON.stringify(items, null, 1)}`,
        schemaName: 'answers_in_words',
        schema: REFINE_SCHEMA,
        maxOutputTokens: 2500,
        ...extra,
      })
      return Object.fromEntries((output.answers ?? []).map((entry) => [entry.ref, entry.answer]))
    },
    async learn(reply, asked) {
      const { output } = await callStructured<{
        facts: Array<{ key: string; value: string; currency: string | null }>
        work_authorization: Array<{ country: string; authorized: boolean | null; needs_sponsorship: boolean | null }>
      }>({
        system: LEARN_SYSTEM,
        user: `QUESTIONS THEY WERE ANSWERING:\n${asked.map((entry) => `- ${entry.question}${entry.options?.length ? ` (choices: ${entry.options.slice(0, 12).join(' / ')})` : ''}`).join('\n')}\n\nTHEIR REPLY:\n${reply}`,
        schemaName: 'facts_about_them',
        schema: LEARN_SCHEMA,
        maxOutputTokens: 800,
        ...extra,
      })
      return {
        facts: (output.facts ?? []).map((fact) => ({ key: fact.key, value: String(fact.value ?? ''), currency: fact.currency })),
        workAuth: (output.work_authorization ?? []).map((row) => ({ country: String(row.country ?? ''), authorized: row.authorized ?? null, needsSponsorship: row.needs_sponsorship ?? null })),
      }
    },
  }
}

/** ISO2 (or EU) for "US", "UK", "United Kingdom", "Kenya"…; null when it isn't a place. */
export function countryCodeOf(text: string): string | null {
  const raw = String(text ?? '').trim()
  if (/^EU$/i.test(raw)) return 'EU'
  if (/^[A-Za-z]{2}$/.test(raw) && countryByCode(raw)) return raw.toUpperCase()
  return regionInText(raw)
}

/**
 * Learned facts that pass the same guards as an answer: a known key, a value,
 * a salary only with a figure they gave, a country that is a country and that
 * they or the question named.
 */
export function vetLearned(learned: Learned, reply: string, asked: Array<{ question: string }>): Learned {
  const words = `${reply} ${asked.map((entry) => entry.question).join(' ')}`
  const seen = new Set<string>()
  const facts = learned.facts
    .map((fact) => ({ ...fact, currency: fact.currency && /^[A-Za-z]{3}$/.test(fact.currency) && !/^null$/i.test(fact.currency) ? fact.currency.toUpperCase() : null }))
    .filter((fact) => {
      if (!(LEARNABLE_KEYS as readonly string[]).includes(fact.key) || !String(fact.value ?? '').trim()) return false
      // One per key, the first said.
      if (seen.has(fact.key)) return false
      seen.add(fact.key)
      // A figure they gave ("90k" → 90000 is theirs; a converted one is not).
      if (/salary/.test(fact.key) && newNumbersIn(fact.value, reply).length) return false
      return true
    })
  // Named by them or by a question they answered: never a guess from the company.
  const named = regionsInText(words)
  const workAuth = learned.workAuth
    .map((row) => ({ ...row, country: String(row.country ?? '').trim() }))
    .map((row) => ({ ...row, code: countryCodeOf(row.country) }))
    .filter((row) => !!row.code && named.has(row.code) && (row.authorized !== null || row.needsSponsorship !== null))
    .map(({ code, ...row }) => ({ ...row, country: code! }))
  return { facts, workAuth }
}

/** Save learned (or stated) facts to their profile; one plain line per fact saved. */
export function keepFacts(person: Person, learned: Learned): string[] {
  const lines: string[] = []
  for (const fact of learned.facts) {
    const label = fieldByKey(fact.key)?.label ?? fact.key
    const saved = saveFieldValue(person, fact.key, fact.value, fact.currency ?? undefined)
    if (saved.ok) lines.push(`${label}: ${fact.value}${fact.currency && /salary/.test(fact.key) ? ` ${fact.currency}` : ''}`)
    else lines.push(`Couldn't save ${label}: ${saved.message}`)
  }
  for (const row of learned.workAuth) {
    const code = countryCodeOf(row.country) ?? row.country
    const saved = saveWorkAuthorization(person, { region: code, authorized: row.authorized, needsSponsorship: row.needsSponsorship })
    const said = [row.authorized === null ? '' : row.authorized ? 'can work there' : "can't work there without a visa", row.needsSponsorship === null ? '' : row.needsSponsorship ? 'needs sponsorship' : 'no sponsorship needed']
      .filter(Boolean)
      .join(', ')
    if (saved.ok) lines.push(`Work rights in ${countryByCode(code)?.name ?? code}: ${said}`)
    else lines.push(`Couldn't save work rights for ${row.country}: ${saved.message}`)
  }
  return lines
}

/** What they said, kept in their words with the questions it answered: a bare "yes" means nothing later without them. */
export function rememberTheirWords(person: Person, topic: Topic, said: string): void {
  const title = TOPICS.find((entry) => entry.id === topic)?.title ?? topic
  // One per reply: a later answer on the same topic does not erase the earlier one.
  const key = `in their words ${topic} ${createHash('sha1').update(said.trim()).digest('hex').slice(0, 10)}`
  bankAnswer(person, key, `${title}. ${said}`.slice(0, 4000))
}

const asText = (answer: ApplyQuestion['answer']): string =>
  answer == null ? '' : typeof answer === 'boolean' ? (answer ? 'Yes' : 'No') : Array.isArray(answer) ? answer.join(', ') : String(answer)

/**
 * Their answers to one waiting application: written into its questions (back
 * to ready when nothing required is left) and banked for every future form:
 * under the question's wording, or for this job alone when it names the
 * employer.
 */
export async function saveTheirAnswers(
  store: Store,
  person: Person,
  attemptId: string,
  answers: Array<{ id: string; answer: ApplyQuestion['answer'] }>,
): Promise<{ ok: boolean; left: number; moved: boolean; error?: string }> {
  const attempt = await store.getAttempt(attemptId)
  if (!attempt || attempt.client_key !== person.applicant.userId) return { ok: false, left: 0, moved: false, error: 'No application with that id.' }
  const saved = await store.answerAttempt(attemptId, answers)
  if (!saved) return { ok: false, left: attempt.pending_questions.length, moved: false, error: `That application isn't waiting on answers (it is ${attempt.status.replace(/_/g, ' ')}).` }
  const posting = await store.getPosting(attempt.job_id)
  const company = posting?.company ?? ''
  const questions = [...(attempt.payload.questions ?? []), ...attempt.pending_questions]
  for (const { id, answer } of answers) {
    const question = questions.find((entry) => entry.id === id)
    const text = asText(answer)
    if (!question || !text || question.kind || question.manual) continue
    const fingerprint = fingerprintQuestion(question.label, company)
    if (!fingerprint) continue
    if (namesCompany(question.label, company)) bankAnswer(person, jobFingerprint(fingerprint, attempt.job_id), text, { jobId: attempt.job_id })
    else bankAnswer(person, fingerprint, text)
  }
  return { ok: true, left: saved.left, moved: saved.left === 0 }
}

const optionNumbers = (ask: Ask) => (ask.options ?? []).join(' ')

/** A model's answer, kept only if it passes every guard and fits the form's question. */
function guarded(raw: string | null | undefined, said: string, ask: { label: string; description?: string; type: ApplyQuestion['type']; options?: string[] }): { answer: ApplyQuestion['answer'] } | { why: string } {
  if (raw == null || !String(raw).trim()) return { why: "your words didn't answer this one" }
  const text = String(raw).trim()
  const invented = newNumbersIn(text, `${said} ${(ask.options ?? []).join(' ')} ${ask.label}`)
  if (invented.length) return { why: `it would have needed a figure you didn't give (${invented.join(', ')})` }
  if (wrongCurrency(`${ask.label} ${ask.description ?? ''}`, text)) return { why: 'it asks for a figure in another currency than the one you gave' }
  const fitted = coerce(text, { type: ask.type, options: ask.options })
  if (fitted == null || fitted === '') return { why: "it didn't fit the form's choices" }
  return { answer: fitted }
}

export async function answerInWords(
  input: { keys: string[]; reply: string },
  deps: { store: Store; person: Person; model: WordsModel; open?: OpenQuestion[] },
): Promise<WordsResult> {
  const reply = input.reply.trim()
  const userId = deps.person.applicant.userId
  const result: WordsResult = { ok: false, filled: [], notCovered: [], applications: [], remembered: [] }
  if (!reply) return { ...result, error: 'No reply given.' }
  const all = deps.open ?? (await openQuestions(deps.store, userId)).flatMap((group) => group.questions)
  const chosen = input.keys.length ? all.filter((question) => input.keys.includes(question.key)) : []
  if (chosen.length === 0) return { ...result, error: 'None of those questions is open any more.' }

  // One item per form's version of each question.
  const items: Array<{ item: RefineItem; ask: Ask }> = []
  for (const question of chosen) {
    for (const ask of question.asks) {
      items.push({
        item: {
          ref: `q${items.length}`,
          question: ask.label,
          ...(ask.description ? { description: ask.description } : {}),
          type: ask.type,
          ...(ask.options ? { options: ask.options } : {}),
          company: ask.company,
          role: ask.role,
        },
        ask,
      })
    }
  }
  // What lasts about them is read alongside, from the same words.
  const asked = chosen.map((question) => ({ question: question.label, ...(question.asks[0]?.options ? { options: question.asks[0].options } : {}) }))
  const learning = deps.model.learn ? deps.model.learn(reply, asked).catch(() => null) : Promise.resolve(null)
  let refined: Record<string, string | null>
  try {
    refined = await deps.model.refine(reply, items.map((entry) => entry.item))
  } catch (error) {
    return { ...result, error: `Couldn't read that into the forms right now (${(error as Error).message.slice(0, 120)}).` }
  }

  const byAttempt = new Map<string, Array<{ id: string; answer: ApplyQuestion['answer'] }>>()
  for (const { item, ask } of items) {
    const kept = guarded(refined[item.ref], `${reply} ${optionNumbers(ask)}`, ask)
    if ('why' in kept) {
      result.notCovered.push({ question: ask.label, company: ask.company, why: kept.why })
      continue
    }
    const list = byAttempt.get(ask.attemptId) ?? []
    list.push({ id: ask.questionId, answer: kept.answer })
    byAttempt.set(ask.attemptId, list)
    result.filled.push({ question: ask.label, company: ask.company, answer: asText(kept.answer) })
  }

  for (const [attemptId, answers] of byAttempt) {
    const ask = items.find((entry) => entry.ask.attemptId === attemptId)!.ask
    const saved = await saveTheirAnswers(deps.store, deps.person, attemptId, answers)
    result.applications.push({ id: attemptId, company: ask.company, role: ask.role, left: saved.left, movedOn: saved.moved })
    if (!saved.ok) result.error = saved.error
  }

  // What lasts about them, to the profile every form is resolved from.
  const learned = await learning
  if (learned) {
    const vetted = vetLearned(learned, reply, asked)
    if (vetted.facts.length || vetted.workAuth.length) result.remembered = keepFacts(deps.person, vetted)
  }

  // What they said, kept in their words for later questions worded differently.
  for (const topic of new Set(chosen.map((question) => question.topic))) {
    const questions = [...new Set(chosen.filter((question) => question.topic === topic).map((question) => question.label))]
    rememberTheirWords(deps.person, topic, `Asked: ${questions.join(' / ').slice(0, 600)}\nThey said: ${reply}`)
  }
  result.ok = (result.filled.length > 0 || result.remembered.length > 0) && !result.error
  return result
}

/** The facts on their profile that forms ask about, in plain lines ('' when none). */
export function factsOnProfile(person: Person): string {
  const p = person.applicant.profile
  const lines: string[] = []
  if (p.desired_salary != null) lines.push(`Salary expectation: ${p.desired_salary} ${p.desired_salary_currency ?? ''} a year`.trim())
  if (p.notice_period_days != null) lines.push(`Notice period: ${p.notice_period_days} days`)
  if (p.earliest_start_date) lines.push(`Earliest start date: ${p.earliest_start_date}`)
  if (p.location || p.country) lines.push(`Lives in: ${[p.location, p.country].filter(Boolean).join(', ')}`)
  if (p.citizenship?.length) lines.push(`Citizenship: ${p.citizenship.join(', ')}`)
  for (const row of p.work_authorizations ?? []) {
    const parts = [
      row.authorized === true ? 'authorized to work there' : row.authorized === false ? 'not authorized to work there' : '',
      row.needs_sponsorship === true ? 'needs visa sponsorship' : row.needs_sponsorship === false ? 'needs no sponsorship' : '',
      row.open_to_contractor_eor === true ? 'open to contracting through an employer of record' : '',
    ].filter(Boolean)
    if (parts.length) lines.push(`Work rights in ${row.region}: ${parts.join(', ')}`)
  }
  return lines.length ? `On their profile (they told us):\n${lines.map((line) => `- ${line}`).join('\n')}` : ''
}

/**
 * Everything they've told us, as text the refiner reads: the facts on their
 * profile, then their own banked answers and replies in their own words
 * (never the agent's unreviewed drafts), newest last in the file, so read
 * from the end.
 */
export function theirAnswers(person: Person): string {
  const p = person.applicant.profile
  const meta = p.answer_meta ?? {}
  const answers = Object.entries(p.custom_answers ?? {})
    .filter(([key, answer]) => answer.trim() && (!meta[key] || meta[key].source === 'user'))
    .reverse()
    .map(([key, answer]) => (key.startsWith('in their words ') ? `In their own words: ${answer}` : `Q: ${key.replace(/#job:.*$/, '').replace(/^field:/, '')}\nA: ${answer}`))
    .join('\n\n')
  return [factsOnProfile(person), answers].filter(Boolean).join('\n\n').slice(0, 16_000)
}

/**
 * Answers deduced from what the applicant has already told us, for
 * questions worded differently from anything they answered ("Do you hold a
 * Bachelor's?" answered once settles "Have you completed a 4-year degree?").
 * Same refiner and guards as answerInWords. Null per question it can't settle.
 */
export async function deduceFromTheirAnswers(
  person: Person,
  questions: Array<Pick<ApplyQuestion, 'id' | 'label' | 'description' | 'type' | 'options'>>,
  job: { company: string; role: string },
  model: Pick<WordsModel, 'refine'>,
): Promise<Record<string, ApplyQuestion['answer']>> {
  if (questions.length === 0) return {}
  const said = theirAnswers(person)
  if (!said.trim()) return {}
  const items: RefineItem[] = questions.map((question, index) => ({
    ref: `q${index}`,
    question: question.label,
    ...(question.description ? { description: question.description } : {}),
    type: question.type,
    ...(question.options?.length ? { options: question.options } : {}),
    company: job.company,
    role: job.role,
  }))
  const refined = await model.refine(said, items)
  const out: Record<string, ApplyQuestion['answer']> = {}
  questions.forEach((question, index) => {
    const kept = guarded(refined[`q${index}`], said, question)
    if ('answer' in kept) out[question.id] = kept.answer
  })
  return out
}
