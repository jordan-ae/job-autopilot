import { randomUUID } from 'node:crypto'
import { newAttempt, type Attempt } from '../attempt.js'
import { coerce } from '../plan/answers.js'
import { postingFromUrl } from '../posting.js'
import type { PoolJob } from '../selection/candidates.js'
import { profileForJob, selectJobs } from '../selection/select.js'
import { REMOTE_PREFERENCES, SENIORITIES, type ApplyQuestion } from '../types.js'
import type { Posting, Store } from '../store/types.js'
import { answerInWords, FACT_KEYS, keepFacts, saveTheirAnswers, vetLearned, type WordsModel } from './answers.js'
import type { ChatState, SessionMode } from './context.js'
import { profileText } from './context.js'
import { forgetNote, rememberNote, topicKey } from './memory.js'
import { onTheForm, openQuestions } from './openQuestions.js'
import type { Person } from './person.js'
import { refillWaiting } from './refill.js'
import type { RunApplication, RunResult } from './runner.js'
import { standingOf, statusWords, type Standing } from './status.js'
import type { ChatStore } from './store.js'
import { routesOf, SETTINGS_FIELDS, TARGETING_FIELDS } from './toolNames.js'

/**
 * The agent's tools: its whole interface to the package. Written after the
 * "agent-computer interface" advice in Anthropic's "Building effective
 * agents": each tool says what it's for, when to use it and what it returns,
 * and its arguments are shaped so mistakes are hard to make:
 *
 *   - lists are edited with add_/remove_, never replaced, so "also skip
 *     gambling" can't wipe the companies and words already avoided;
 *   - an application is named by the id a read tool returned, and every write
 *     re-checks it belongs to this person and is in a state the action allows;
 *   - pressing submit has no tool of its own: a send runs the browser in the
 *     session's mode, and in a submit session the press still waits for the
 *     person to type the company's name in the terminal.
 *
 * Every result is the ground truth the model replies from, refusals
 * included: they come back as { ok: false, error }.
 */

export interface ToolContext {
  store: Store
  chat: ChatStore
  person: Person
  /** The postings loaded for this session (--jobs). */
  jobs: PoolJob[]
  mode: SessionMode
  now: Date
  /** The account as of the turn's start. */
  state: ChatState
  /** Their message this turn: a send needs them to have asked for one in it. */
  message?: string
  /** Runs one application in the browser now, in the session's mode. */
  run: RunApplication
  /** Reads their words into the forms (answers.ts); null without a model key. */
  words: WordsModel | null
  /** A line shown in the terminal now, outside the reply (a settings change). */
  notify?: (line: string) => void
  /** The planner; tests and the eval swap it. */
  select?: typeof selectJobs
}

/**
 * Their message asks for an action: "send it", "submit", "apply", "go ahead",
 * or a yes to the agent's offer. A question about it ("is the Northwind one
 * sent?") is not one: in Arkoo's live eval the model twice sent a real
 * application on a status question alone.
 */
export const ASKS_TO_SEND = /\b(?:send|submit|apply|approve|go ahead|go for it|do it|yes|yep|yeah|yup|sure|ok(?:ay)?|please do|ship it)\b/i

/** "Is it sent now", "when did it start", "what happened?": asking, not telling. */
const STATUS_QUESTION = /\?\s*$|^\s*(?:is|are|was|were|did|does|do|has|have|had|when|why|what|how|where|which|who)\b/i

/**
 * Their message is a go: anything but a question about it, unless that
 * question itself asks for it ("can you apply to Northwind?"). A list of go
 * words refused "try another one!": only questions are the risk.
 */
export function asksToAct(message: string): boolean {
  return ASKS_TO_SEND.test(message) || !STATUS_QUESTION.test(message)
}

export interface ToolOutcome {
  ok: boolean
  /** What the model reads back. Plain data; refusals carry `error` in words. */
  result: Record<string, unknown>
}

export interface ChatTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** Changes something (an application, the profile, a note): replies may only claim changes after one of these succeeded. */
  write: boolean
  /** The step line the terminal shows while it runs. */
  label: (args: Record<string, unknown>) => string
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>
}

// ── argument readers: the model's JSON, made safe ────────────────────────────

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null
const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : null)
const list = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)

const refuse = (error: string, extra: Record<string, unknown> = {}): ToolOutcome => ({ ok: false, result: { ok: false, error, ...extra } })
const done = (result: Record<string, unknown>): ToolOutcome => ({ ok: true, result: { ok: true, ...result } })

/** Add and remove entries, case-insensitively, keeping the existing spelling and order. */
export function editList(current: string[], add: string[], remove: string[]): string[] {
  const drop = new Set(remove.map((item) => item.toLowerCase()))
  const next = current.filter((item) => !drop.has(item.toLowerCase()))
  const have = new Set(next.map((item) => item.toLowerCase()))
  for (const item of add) {
    if (drop.has(item.toLowerCase()) || have.has(item.toLowerCase())) continue
    next.push(item)
    have.add(item.toLowerCase())
  }
  return next
}

const STR_LIST = { type: 'array', items: { type: 'string' } }

// ── jobs and postings ────────────────────────────────────────────────────────

const ATS_NAMES: Record<string, string> = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby' }

interface JobFacts {
  company: string
  role: string
  url: string
  location: string
  posted?: string
  salary?: string
  /** Where the application goes. */
  applies_on: string
  /** The job board it was found on, when it was. */
  listed_on?: string
}

function salaryOf(job: Pick<PoolJob, 'salary_min' | 'salary_max' | 'salary_currency'>): string | undefined {
  const { salary_min: low, salary_max: high } = job
  if (low == null && high == null) return undefined
  const range = low != null && high != null && low !== high ? `${low}-${high}` : String(low ?? high)
  return `${range}${job.salary_currency ? ` ${job.salary_currency}` : ''}`
}

function factsOf(job: { company: string; role: string; apply_url: string; location?: string | null; ats?: string; found_on?: string | null; posted_at?: string | null } & Partial<Pick<PoolJob, 'salary_min' | 'salary_max' | 'salary_currency'>>): JobFacts {
  const company = job.company || 'the employer'
  return {
    company: job.company,
    role: job.role,
    url: job.apply_url,
    location: job.location ?? '',
    ...(job.posted_at ? { posted: job.posted_at.slice(0, 10) } : {}),
    ...(salaryOf({ salary_min: job.salary_min ?? null, salary_max: job.salary_max ?? null, salary_currency: job.salary_currency ?? null }) ? { salary: salaryOf({ salary_min: job.salary_min ?? null, salary_max: job.salary_max ?? null, salary_currency: job.salary_currency ?? null }) } : {}),
    applies_on: job.ats && ATS_NAMES[job.ats] ? `${company}'s own ${ATS_NAMES[job.ats]} form` : `${company}'s site, where the browser looks for the form`,
    ...(job.found_on ? { listed_on: job.found_on } : {}),
  }
}

/** A posting as the store keeps it, from a job of the pool. */
function postingOfJob(job: PoolJob): Posting {
  return postingFromUrl(job.apply_url, { company: job.company, role: job.role, location: job.location, description: job.description ?? job.short_description ?? '', foundOn: job.found_on ?? undefined })
}

/** Posting text as the model reads it: tags and entities gone, whitespace folded. */
export function postingText(raw: string): string {
  return raw
    .replace(/<\s*(br|\/p|\/li|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}

const POSTING_CHARS = 5000

// ── applications ─────────────────────────────────────────────────────────────

const SHOW = ['needs_you', 'in_progress', 'sent', 'skipped', 'all'] as const
type Show = (typeof SHOW)[number]

const NEEDS_YOU: ReadonlySet<Standing> = new Set(['ready', 'needs_answers', 'needs_go', 'checked', 'finish_yourself', 'unconfirmed'])

function inShow(standing: Standing | null, show: Show): boolean {
  if (show === 'all') return true
  if (!standing) return false
  if (show === 'needs_you') return NEEDS_YOU.has(standing)
  if (show === 'in_progress') return standing === 'with_browser'
  if (show === 'sent') return standing === 'sent'
  return standing === 'skipped' || standing === 'failed'
}

/** What can be done with it now, in this session. */
function actionsFor(attempt: Attempt, mode: SessionMode): string[] {
  const standing = standingOf(attempt)
  const actions: string[] = []
  if (standing === 'ready' || (mode === 'submit' && (standing === 'needs_go' || standing === 'checked' || standing === 'failed'))) actions.push('send')
  if (standing === 'needs_answers') actions.push('answer_questions')
  if (standing && ['needs_answers', 'needs_go', 'checked', 'finish_yourself', 'ready'].includes(standing)) actions.push('mark_filed')
  if (standing && ['ready', 'needs_answers', 'needs_go', 'checked', 'finish_yourself', 'failed'].includes(standing)) actions.push('skip')
  return actions
}

/** Why it was picked, when the planner picked it: a 0-100 match and its reason. */
function pickedBecause(attempt: Attempt): { match?: number; picked_because?: string } {
  const selection = (attempt.gate_results?.selection ?? null) as { reason?: string } | null
  const score = attempt.match_score
  return {
    ...(typeof score === 'number' && Number.isFinite(score) ? { match: Math.round(score * 100) } : {}),
    ...(selection?.reason ? { picked_because: selection.reason.slice(0, 300) } : {}),
  }
}

async function mine(ctx: ToolContext, id: string): Promise<Attempt | null> {
  const attempt = id ? await ctx.store.getAttempt(id) : null
  return attempt && attempt.client_key === ctx.person.applicant.userId ? attempt : null
}

function why(attempt: Attempt): string | undefined {
  const reason = (attempt.error || attempt.blocked_reason || '').trim()
  return reason ? reason.slice(0, 300) : undefined
}

const listApplications = async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> => {
  const show: Show = (SHOW as readonly string[]).includes(str(args.show)) ? (str(args.show) as Show) : 'needs_you'
  const days = str(args.since) === 'today' ? 1 : str(args.since) === 'week' ? 7 : str(args.since) === 'all' ? 3650 : 31
  const since = ctx.now.getTime() - days * 86_400_000
  const attempts = (await ctx.store.listAttempts(ctx.person.applicant.userId))
    .filter((attempt) => Date.parse(attempt.submitted_at ?? attempt.created_at) >= since)
    .filter((attempt) => inShow(standingOf(attempt), show))
    .sort((a, b) => (b.submitted_at ?? b.created_at).localeCompare(a.submitted_at ?? a.created_at))
  const items = await Promise.all(
    attempts.slice(0, 20).map(async (attempt) => {
      const posting = await ctx.store.getPosting(attempt.job_id)
      return {
        id: attempt.id,
        company: posting?.company || 'unknown company',
        role: posting?.role || 'unknown role',
        url: posting?.apply_url || attempt.target_url,
        ...(posting?.location ? { location: posting.location } : {}),
        status: statusWords(attempt),
        ...(why(attempt) ? { why: why(attempt) } : {}),
        when: attempt.submitted_at ?? attempt.created_at,
        ...pickedBecause(attempt),
        can: actionsFor(attempt, ctx.mode),
      }
    }),
  )
  return done({ show, total: attempts.length, showing: items.length, applications: items })
}

const getApplication = async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> => {
  const attempt = await mine(ctx, str(args.application_id))
  if (!attempt) return refuse('No application with that id. Use applications to find the right id.')
  const posting = await ctx.store.getPosting(attempt.job_id)
  const receipt = await ctx.store.getReceipt(attempt.id).catch(() => null)
  const questions = attempt.pending_questions.map((question) => ({
    id: question.id,
    question: question.label,
    type: question.type,
    required: question.required,
    ...(question.options?.length ? { options: question.options } : {}),
    ...(onTheForm(question) ? { only_they_can_answer: 'on the form itself (consent, EEO, a file or something only they can do)' } : {}),
  }))
  const runs = (attempt.payload.executorRuns ?? []) as Array<{ finishedAt?: string; mode?: string; status?: string; reason?: string }>
  return done({
    id: attempt.id,
    ...(posting ? factsOf(posting) : { url: attempt.target_url }),
    status: statusWords(attempt),
    ...(why(attempt) ? { why: why(attempt) } : {}),
    ...pickedBecause(attempt),
    created: attempt.created_at,
    ...(attempt.submitted_at ? { sent: attempt.submitted_at } : {}),
    ...(attempt.confirmation ? { employer_said: attempt.confirmation.slice(0, 300) } : {}),
    ...(questions.length ? { open_questions: questions } : {}),
    runs: runs.slice(-3).map((run) => ({ when: run.finishedAt, mode: run.mode, ended: run.status, reason: run.reason })),
    ...(receipt ? { receipt: 'kept: job-autopilot show ' + attempt.id } : {}),
    can: actionsFor(attempt, ctx.mode),
  })
}

/** What a run's ending means, in plain words the model can repeat. */
function noteFor(result: RunResult, mode: SessionMode): string {
  switch (result.standing) {
    case 'sent':
      return "Submitted: the employer's page confirmed it."
    case 'checked':
      return mode === 'rehearse'
        ? 'Filled, every pre-submit check run and a screenshot taken, then stopped: nothing was sent. This session is a rehearsal; to send, they restart the chat with --submit.'
        : 'Filled and checked, then stopped before submit: nothing was sent. This session is a dry run; to send, they restart the chat with --submit.'
    case 'needs_go':
      return 'Filled and checked, held for their go before submit: nothing was sent. apply with action send sends it.'
    case 'needs_answers':
      return 'The form asks things not on file: open_questions lists them; ask them, then answer_questions. Nothing was sent.'
    case 'finish_yourself':
      return "Handed back: it can't be finished here (see why); they finish it themselves on the employer's site. Nothing was sent."
    case 'unconfirmed':
      return "Submit was pressed, but the page didn't confirm it in time: they should check their email or the employer's site before applying again."
    case 'failed':
      return 'The run failed (see why). Nothing was sent.'
    case 'ready':
      return 'It stopped before the browser finished; nothing was sent. It can be run again with send.'
    default:
      return `It ended: ${result.status}.`
  }
}

async function runNow(ctx: ToolContext, attemptId: string, extra: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const result = await ctx.run(attemptId)
  if (!result.ok && !result.standing) return refuse(result.error ?? "The run couldn't start.", { application_id: attemptId })
  return done({
    application_id: attemptId,
    ...extra,
    status: result.status,
    ...(result.why ? { why: result.why } : {}),
    ...(result.questions ? { waiting_on_questions: result.questions } : {}),
    ...(result.confirmation ? { employer_said: result.confirmation } : {}),
    ...(result.error ? { problem: result.error } : {}),
    note: noteFor(result, ctx.mode),
  })
}

/** A fresh attempt for the same posting, for a send in this session: the old one is dropped, its answers carried over. */
async function replace(ctx: ToolContext, old: Attempt): Promise<Attempt> {
  const attempt = newAttempt({
    id: randomUUID().slice(0, 8),
    userId: old.client_key,
    jobId: old.job_id,
    targetUrl: old.target_url,
    tailoredDocumentId: ctx.person.applicant.documentId,
    questions: (old.payload.questions ?? []).filter((question) => question.answer != null),
    dryRun: ctx.mode !== 'submit',
    profileId: old.profile_id ?? null,
    matchScore: old.match_score == null || !Number.isFinite(Number(old.match_score)) ? null : Number(old.match_score),
    gateResults: old.gate_results?.selection ? { selection: old.gate_results.selection } : {},
    // Their asking is the go.
    approvedAt: ctx.mode === 'submit' ? ctx.now.toISOString() : null,
    now: ctx.now,
  })
  await ctx.store.createAttempt(attempt)
  await ctx.store.settleAttempt(old.id, 'skipped', ctx.now)
  return attempt
}

const NOT_ASKED = "They haven't asked for that in this message: a question about it isn't a go. Tell them where it stands and ask whether they want it."

async function sendApplication(attempt: Attempt, ctx: ToolContext): Promise<ToolOutcome> {
  const standing = standingOf(attempt)
  if (standing === 'ready' && (ctx.mode === 'submit' ? attempt.dry_run === false : true)) return runNow(ctx, attempt.id)
  if (ctx.mode !== 'submit') {
    return refuse(
      `This session is a ${ctx.mode === 'rehearse' ? 'rehearsal' : 'dry run'}: nothing can be sent in it. It is ${statusWords(attempt)}. To send, they restart the chat with --submit and ask again.`,
      { code: 'session_mode' },
    )
  }
  if (standing === 'needs_go') {
    if (!(await ctx.store.approveAttempt(attempt.id))) return refuse(`It can't be approved now: it is ${statusWords(attempt)}.`)
    return runNow(ctx, attempt.id)
  }
  if (standing === 'ready' || standing === 'checked' || standing === 'failed') {
    const fresh = await replace(ctx, attempt)
    return runNow(ctx, fresh.id, { replaces: attempt.id })
  }
  const because: Partial<Record<Standing, string>> = {
    needs_answers: 'It is waiting on their answers first: open_questions, then answer_questions.',
    finish_yourself: "It was handed back for them to finish on the employer's site; once they have, mark_filed records it.",
    unconfirmed: "Submit was already pressed on it: sending again could apply twice. They should check their email or the employer's site.",
    sent: 'It was already sent.',
    skipped: 'It was skipped; apply to the job again to start a new one.',
    with_browser: 'A browser run holds it right now.',
  }
  return refuse(standing ? (because[standing] ?? `It is ${statusWords(attempt)}.`) : `It is ${statusWords(attempt)}.`)
}

/** The posting a job_id or url names: from the session's postings, the store, or a link they pasted. */
async function postingFor(args: Record<string, unknown>, ctx: ToolContext): Promise<{ posting: Posting; job: PoolJob | null } | { error: string }> {
  const jobId = str(args.job_id)
  if (jobId) {
    const job = ctx.jobs.find((entry) => entry.id === jobId)
    if (job) return { posting: postingOfJob(job), job }
    const known = await ctx.store.getPosting(jobId)
    if (known) return { posting: known, job: null }
    return { error: 'No job with that id in this session. Use find_jobs for ids, or apply with the posting\'s url.' }
  }
  const url = str(args.url)
  if (!url) return { error: 'Give the job_id of a job they picked, or the url of a posting.' }
  try {
    return { posting: postingFromUrl(url, { company: str(args.company) || undefined, role: str(args.role) || undefined }), job: null }
  } catch {
    return { error: "That isn't a link to a posting." }
  }
}

async function applyToJob(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const found = await postingFor(args, ctx)
  if ('error' in found) return refuse(found.error)
  const { posting, job } = found
  const userId = ctx.person.applicant.userId
  // Already started: their "apply" is a send of that one.
  const live = (await ctx.store.listAttempts(userId)).find((attempt) => attempt.job_id === posting.id && !['abandoned', 'failed'].includes(attempt.status))
  if (live) {
    const standing = standingOf(live)
    if (standing === 'sent' || standing === 'unconfirmed' || standing === 'with_browser' || standing === 'finish_yourself' || standing === 'needs_answers') {
      return done({ application_id: live.id, status: statusWords(live), note: 'They already have an application for this job; nothing new was started.' })
    }
    return sendApplication(live, ctx)
  }
  const known = await ctx.store.getPosting(posting.id)
  if (known && !known.active) return refuse('That posting has closed.', { code: 'job_gone' })
  await ctx.store.savePosting({ ...posting, ...(known ? { description: known.description || posting.description } : {}) })
  // With several resume profiles, the one that fits this job best (selection/pickProfile.ts) names it on the receipt.
  const pick = job ? await profileForJob({ store: ctx.store, applicant: ctx.person.applicant, job, now: ctx.now }).catch(() => null) : null
  const attempt = newAttempt({
    id: randomUUID().slice(0, 8),
    userId,
    jobId: posting.id,
    targetUrl: posting.apply_url,
    tailoredDocumentId: ctx.person.applicant.documentId,
    dryRun: ctx.mode !== 'submit',
    profileId: pick?.profileId ?? null,
    // Their asking is the go: it is pressed only once every gate passes and they type the company's name.
    approvedAt: ctx.mode === 'submit' ? ctx.now.toISOString() : null,
    now: ctx.now,
  })
  await ctx.store.createAttempt(attempt)
  return runNow(ctx, attempt.id, pick && ctx.person.applicant.targeting.length > 1 ? { cv_profile: pick.profileName } : {})
}

// ── settings and targeting ───────────────────────────────────────────────────

type Changed = Record<string, { before: unknown; after: unknown }>

function settingsChange(args: Record<string, unknown>, ctx: ToolContext): { changed: Changed; adjusted: string[] } {
  const changed: Changed = {}
  const adjusted: string[] = []
  ctx.person.update((file) => {
    const before = { ...ctx.person.applicant.settings }
    const next: Record<string, unknown> = { ...(file.settings ?? {}) }
    const daily = num(args.daily_target)
    if (daily !== null) {
      const clamped = Math.min(Math.max(Math.round(daily), 1), 50)
      if (clamped !== daily) adjusted.push(`picks a time is between 1 and 50, so ${clamped}`)
      next.dailyTarget = clamped
    }
    const remote = bool(args.remote_only)
    if (remote !== null) next.remoteOnly = remote
    const lists = [
      ['locations', 'add_locations', 'remove_locations'],
      ['excludedCompanies', 'add_avoided_companies', 'remove_avoided_companies'],
      ['excludedKeywords', 'add_avoided_keywords', 'remove_avoided_keywords'],
    ] as const
    for (const [field, add, remove] of lists) {
      if (list(args[add]).length || list(args[remove]).length) next[field] = editList(before[field] ?? [], list(args[add]), list(args[remove]))
    }
    for (const field of ['dailyTarget', 'remoteOnly', 'locations', 'excludedCompanies', 'excludedKeywords'] as const) {
      if (field in next && JSON.stringify(next[field]) !== JSON.stringify(before[field])) changed[field] = { before: before[field], after: next[field] }
    }
    file.settings = next
  })
  return { changed, adjusted }
}

function targetingChange(args: Record<string, unknown>, ctx: ToolContext): Changed {
  const changed: Changed = {}
  ctx.person.update((file) => {
    const entries = [...(file.targeting ?? [])]
    // The first resume profile's targeting: the one most people have.
    const raw = entries[0] ?? { id: 'main', name: 'Main' }
    const before = ctx.person.applicant.targeting[0] ?? null
    const next = { ...raw }
    const roles = before?.targetTitles ?? []
    if (list(args.add_target_roles).length || list(args.remove_target_roles).length) next.targetTitles = editList(roles, list(args.add_target_roles), list(args.remove_target_roles))
    if (list(args.add_must_have_skills).length || list(args.remove_must_have_skills).length) {
      next.mustHaveSkills = editList(before?.mustHaveSkills ?? [], list(args.add_must_have_skills), list(args.remove_must_have_skills))
    }
    const seniority = str(args.seniority)
    if ((SENIORITIES as readonly string[]).includes(seniority) && seniority) next.seniority = seniority as (typeof SENIORITIES)[number]
    const style = str(args.work_style) || (args.remote_only === true ? 'remote' : '')
    if ((REMOTE_PREFERENCES as readonly string[]).includes(style)) next.remotePreference = style as (typeof REMOTE_PREFERENCES)[number]
    const floor = num(args.salary_floor)
    if (floor !== null) next.salaryFloor = floor > 0 ? Math.round(floor) : null
    const currency = str(args.salary_currency).toUpperCase()
    if (/^[A-Z]{3}$/.test(currency)) next.salaryFloorCurrency = currency
    for (const [key, value] of Object.entries(next)) {
      const was = (before as unknown as Record<string, unknown> | null)?.[key]
      if (key !== 'id' && key !== 'name' && JSON.stringify(value) !== JSON.stringify(was)) changed[key] = { before: was ?? null, after: value }
    }
    entries[0] = next
    file.targeting = entries
  })
  return changed
}

// ── the tools ────────────────────────────────────────────────────────────────

const route = (name: string, args: Record<string, unknown>) => routesOf(name, args)[0]

const applications: ChatTool = {
  name: 'applications',
  description:
    "Their applications, as the store has them now. With no application_id: a list with company, role, link, location, status, the planner's match (0-100) and why it picked each, and what can be done with each in this session. With an application_id: everything about that one, including the questions it waits on (ids and allowed options), its last runs and the actions allowed now. Use it for any question about what was applied to, what's waiting on them, what failed or was skipped, and before acting on one you haven't looked at this turn. Never guess names, counts or statuses.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      application_id: { type: 'string', description: 'One application, by the id a list or ACCOUNT gave. Leave out for a list.' },
      show: {
        type: 'string',
        enum: [...SHOW],
        description: 'For a list. needs_you (default): ready to run, waiting on their answers or their go, checked in a dry run, or for them to finish. in_progress: with the browser now. sent, skipped (incl. failed), or all.',
      },
      since: { type: 'string', enum: ['today', 'week', 'month', 'all'], description: "For a list: how far back. Default 'month'." },
    },
  },
  write: false,
  label: (args) => (route('applications', args) === 'applications.get' ? 'Opening that application' : 'Looking up your applications'),
  run: (args, ctx) => (route('applications', args) === 'applications.get' ? getApplication(args, ctx) : listApplications(args, ctx)),
}

const apply: ChatTool = {
  name: 'apply',
  description:
    "Apply, send, skip or file, for real, now. Only when they plainly ask for it in this message about a specific job or application; if it's unclear which, ask. action 'send' (the default): with a job_id they picked (from find_jobs) or the url of a posting they pasted, starts an application and runs the browser on it now: it writes what the form asks from their profile, CV and answers, fills the employer's form and, in a submit session, presses submit once every check passes and they type the company's name. With an application_id, runs one that is ready, waiting for their go, or checked in a dry run. 'mark_filed' (application_id): they applied on the employer's site themselves. 'skip' (application_id): drop it. A run takes a few minutes; the result says where it ended, and only 'sent' means sent.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      job_id: { type: 'string', description: 'A job they picked from find_jobs, to apply to it.' },
      url: { type: 'string', description: "A posting's link they pasted, to apply to it." },
      company: { type: 'string', description: "With url: the employer, when the link doesn't say." },
      role: { type: 'string', description: "With url: the job title, when the link doesn't say." },
      application_id: { type: 'string', description: 'One of their applications, to send, skip or mark filed.' },
      action: { type: 'string', enum: ['send', 'mark_filed', 'skip'], description: "Default 'send'." },
    },
  },
  write: true,
  label: (args) => {
    const to = route('apply', args)
    return to === 'apply.job' ? 'Starting the application in the browser' : to === 'apply.skip' ? 'Dropping that one' : to === 'apply.mark_filed' ? 'Recording that you applied' : 'Running that application in the browser'
  },
  run: async (args, ctx) => {
    const to = route('apply', args)
    if (to === 'apply.unclear') return refuse('Give the job_id of a job they picked or a posting url to apply to it, or the application_id of one of their applications to send, skip or mark filed.')
    if ((to === 'apply.job' || to === 'apply.send') && ctx.message !== undefined && !asksToAct(ctx.message)) return refuse(NOT_ASKED, { code: 'not_asked' })
    if (to === 'apply.job') return applyToJob(args, ctx)
    const attempt = await mine(ctx, str(args.application_id))
    if (!attempt) return refuse('No application with that id. Use applications to find the right id.')
    if (to === 'apply.send') return sendApplication(attempt, ctx)
    if (to !== 'apply.skip' && to !== 'apply.mark_filed') return refuse("action must be 'send', 'mark_filed' or 'skip'.")
    const settled = await ctx.store.settleAttempt(attempt.id, to === 'apply.skip' ? 'skipped' : 'filed', ctx.now)
    if (!settled) return refuse(`It can't be ${to === 'apply.skip' ? 'skipped' : 'marked filed'} now: it is ${statusWords(attempt)}.`)
    if (to === 'apply.mark_filed') {
      const posting = await ctx.store.getPosting(attempt.job_id)
      await ctx.store.recordApplication({ userId: attempt.client_key, jobId: attempt.job_id, attemptId: attempt.id, company: posting?.company ?? '', role: posting?.role ?? '', url: posting?.apply_url ?? attempt.target_url, source: 'applicant' })
    }
    return done({ application_id: attempt.id, status: statusWords(settled) })
  },
}

const openQuestionsTool: ChatTool = {
  name: 'open_questions',
  description:
    "Every question their applications are waiting on, merged (the same question on several forms is one) and grouped by topic, quick facts first. When applications need answers, use this instead of going form by form. Ask about THEM, not about the forms: questions marked about 'you' are facts about the person, so put each as one plain question in your own words ('Do you have a bachelor's degree?', 'What base salary are you after, and in which currency?', 'Can you work in the US without a visa, or would you need sponsorship?'), a few quick ones in one breath, with no company names or option lists; say that what they tell you is remembered and no application will ask it again. Questions about 'this company' (why them, who you know there) name the company. Invite them to say as much as they like. Then pass their reply, word for word, to answer_questions as `reply`, with the keys it answers. Consent, EEO and file questions aren't here: they answer those on the form itself.",
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  write: false,
  label: () => 'Gathering the open questions',
  run: async (_args, ctx) => {
    const groups = await openQuestions(ctx.store, ctx.person.applicant.userId)
    if (groups.length === 0) return done({ groups: [], note: 'No application is waiting on answers.' })
    return done({
      groups: groups.map((group) => ({
        topic: group.topic,
        title: group.title,
        questions: group.questions.map((question) => ({
          key: question.key,
          about: question.perCompany ? 'this company' : 'you',
          question: question.label,
          type: question.type,
          ...(question.asks[0]?.options ? { options: question.asks[0].options } : {}),
          for: question.asks.map((ask) => `${ask.role} at ${ask.company}`),
        })),
      })),
    })
  },
}

const answerQuestions: ChatTool = {
  name: 'answer_questions',
  description:
    "Fill the questions their applications wait on with what THEY told you, never guesses. Usually: pass their reply word for word as `reply`, with the `keys` from open_questions it answers. It writes each form's answer from their words (the matching option, the number, or a polished first-person version for written questions, never anything they didn't say), saves it to every application asking it, keeps the lasting facts in it (degree, pay, notice, where they can work and whether they need sponsorship…) so no application asks again, and re-checks every waiting application. The result says what was filled, what was remembered about them, what their words didn't cover (ask about those next, plainly) and which applications are ready to run again (send runs them). For one application's specific questions instead: application_id with answers by the question ids from applications.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      reply: { type: 'string', description: 'Their message, verbatim.' },
      keys: { type: 'array', items: { type: 'string' }, description: 'Question keys from open_questions that this reply answers.' },
      application_id: { type: 'string', description: 'With answers: one application whose questions they answered.' },
      answers: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['question_id', 'answer'],
          properties: { question_id: { type: 'string' }, answer: { type: 'string' } },
        },
      },
    },
  },
  write: true,
  label: () => 'Filling in your answers',
  run: async (args, ctx) => {
    if (route('answer_questions', args) === 'answer_questions.words') {
      if (!ctx.words) return refuse('No model key is set (LLM_API_KEY), so their words cannot be read into the forms. Answer per question instead: application_id with answers by question id.')
      const keys = list(args.keys)
      const outcome = await answerInWords({ keys, reply: str(args.reply) }, { store: ctx.store, person: ctx.person, model: ctx.words })
      if (!outcome.ok && outcome.filled.length === 0 && outcome.remembered.length === 0) {
        return refuse(outcome.error ?? "Their words didn't answer any of those questions.", { not_covered: outcome.notCovered })
      }
      // What they just told us may settle questions on the other waiting forms, worded differently.
      const others = (await refillWaiting(ctx.store, ctx.person, ctx.words).catch(() => [])).filter((entry) => entry.filled > 0)
      return done({
        filled: outcome.filled,
        ...(outcome.remembered.length ? { remembered_about_them: outcome.remembered } : {}),
        not_covered: outcome.notCovered,
        applications: outcome.applications.map((app) => ({ id: app.id, job: `${app.role} at ${app.company}`, ...(app.movedOn ? { ready_to_run: true } : { still_waiting_on: app.left }) })),
        ...(others.length
          ? { also_answered_from_what_they_said: others.map((entry) => ({ id: entry.id, job: `${entry.role} at ${entry.company}`, questions_answered: entry.filled, ...(entry.left === 0 ? { ready_to_run: true } : { still_waiting_on: entry.left }) })) }
          : {}),
        ...(outcome.error ? { problem: outcome.error } : {}),
      })
    }
    const attempt = await mine(ctx, str(args.application_id))
    if (!attempt) return refuse('No application with that id.')
    if (attempt.status !== 'needs_input') return refuse(`That application isn't waiting on answers (it is ${statusWords(attempt)}).`)
    const questions = new Map(attempt.pending_questions.map((question) => [question.id, question]))
    const answers: Array<{ id: string; answer: ApplyQuestion['answer'] }> = []
    const refused: string[] = []
    for (const entry of (Array.isArray(args.answers) ? args.answers : []) as Array<Record<string, unknown>>) {
      const question = questions.get(str(entry.question_id))
      const text = str(entry.answer)
      if (!question || !text) continue
      if (onTheForm(question)) {
        refused.push(`${question.label}: only they can answer it, on the form`)
        continue
      }
      const fitted = coerce(text, question)
      if (fitted == null || fitted === '') refused.push(`${question.label}: "${text}" isn't one of its choices`)
      else answers.push({ id: question.id, answer: fitted })
    }
    if (answers.length === 0) return refuse(refused.length ? refused.join('; ') : 'No answers given.')
    const saved = await saveTheirAnswers(ctx.store, ctx.person, attempt.id, answers)
    if (!saved.ok) return refuse(saved.error ?? "Couldn't save those answers.")
    return done({ filled: answers.length, ...(refused.length ? { not_filled: refused } : {}), ...(saved.moved ? { ready_to_run: true } : { still_waiting_on: saved.left }) })
  },
}

const findJobs: ChatTool = {
  name: 'find_jobs',
  description:
    "Find jobs for them among the postings loaded in this session. For 'find me jobs', 'what can I apply to', 'check for jobs', leave company and title out: that runs the planner (their target roles, remote and avoided words, whether the employer hires where they live, jobs already tried, and a 0-100 match read from each posting). Each match has a job_id for apply and read_posting; eligibility is 'eligible' (the posting hires where they live) or 'unclear' (it doesn't say); can_apply says how sure the form filler is, so recommend ones with can_apply yes. Give company or title only to look up one company's openings or check that a title exists: a plain word search of the postings, which knows nothing about their fit.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      company: { type: 'string', description: "Only to look up one company's openings." },
      title: { type: 'string', description: "Only to check a specific job title exists, e.g. 'data engineer'. Leave out to find jobs that fit them." },
      remote_only: { type: 'boolean', description: 'With company or title: remote postings only.' },
      how_many: { type: 'integer', description: 'Matches to show, 1-12, default 8.' },
    },
  },
  write: false,
  label: (args) => (route('find_jobs', args) === 'find_jobs.lookup' ? 'Searching the postings' : 'Finding the postings that fit you'),
  run: async (args, ctx) => {
    if (ctx.jobs.length === 0) return refuse("No postings are loaded in this session. They can restart the chat with --jobs <jobs.json>, or paste a posting's link to apply to it.")
    const shown = Math.min(Math.max(num(args.how_many) ?? 8, 1), 12)
    if (route('find_jobs', args) === 'find_jobs.lookup') {
      const words = str(args.title).toLowerCase().split(/\s+/).filter(Boolean)
      const company = str(args.company).toLowerCase()
      const remote = bool(args.remote_only) === true
      const hits = ctx.jobs.filter(
        (job) =>
          words.every((word) => job.role.toLowerCase().includes(word)) &&
          (!company || job.company.toLowerCase().includes(company)) &&
          (!remote || job.is_remote || /remote/i.test(job.location ?? '')),
      )
      return done({ found: hits.length, jobs: hits.slice(0, shown).map((job) => ({ job_id: job.id, ...factsOf(job) })) })
    }
    let plan
    try {
      plan = await (ctx.select ?? selectJobs)({ store: ctx.store, applicant: ctx.person.applicant, jobs: ctx.jobs, wanted: 10, now: ctx.now })
    } catch (error) {
      return refuse(`The planner couldn't run: ${(error as Error).message}. If they have no target roles yet, ask what roles they want and save them with update_search.`)
    }
    // Ones the form filler carries first: on a page the browser has to search, it may find no form.
    const fills = (to: string) => (to === 'fill' ? 0 : 1)
    const matches = [...plan.picks, ...plan.reserves]
      .sort((a, b) => fills(a.route) - fills(b.route) || (a.eligibility === 'eligible' ? 0 : 1) - (b.eligibility === 'eligible' ? 0 : 1) || b.matchScore - a.matchScore)
      .slice(0, shown)
      .map((pick) => ({
        job_id: pick.job.id,
        ...factsOf(pick.job),
        match: Math.round(pick.matchScore * 100),
        eligibility: pick.eligibility === 'eligible' ? 'eligible' : 'unclear',
        eligibility_why: pick.eligibilityReason.slice(0, 160),
        can_apply: fills(pick.route) === 0 ? "yes: the employer's own form, which the form filler carries" : "maybe: the browser has to find the form from the posting's page",
      }))
    const passedOver: Record<string, number> = {}
    for (const skip of plan.skips) passedOver[skip.code] = (passedOver[skip.code] ?? 0) + 1
    return done({
      looked_at: plan.counts.pool,
      fit_their_roles: plan.counts.relevant,
      ...(Object.keys(passedOver).length ? { passed_over: passedOver } : {}),
      matches,
      ...(matches.length === 0 ? { why_none: plan.notes.join(' ') || 'Nothing passed eligibility and their minimum match.' } : {}),
    })
  },
}

const readPosting: ChatTool = {
  name: 'read_posting',
  description:
    'Read a job posting in full: what the role is, what they ask for (years, skills, location rules, visas), salary when published. Use it before giving your read on how well a job fits them, flagging a gap, or answering what a role involves. Takes an application_id (from applications) or a job_id (from find_jobs). Compare it with get_profile to judge the fit.',
  parameters: { type: 'object', additionalProperties: false, properties: { application_id: { type: 'string' }, job_id: { type: 'string' } } },
  write: false,
  label: () => 'Reading the posting',
  run: async (args, ctx) => {
    let facts: JobFacts | null = null
    let text = ''
    let open = true
    const job = str(args.job_id) ? ctx.jobs.find((entry) => entry.id === str(args.job_id)) : undefined
    if (job) {
      facts = factsOf(job)
      text = job.description ?? job.short_description ?? ''
    } else {
      let postingId = str(args.job_id)
      if (str(args.application_id)) {
        const attempt = await mine(ctx, str(args.application_id))
        if (!attempt) return refuse('No application with that id.')
        postingId = attempt.job_id
      }
      if (!postingId) return refuse('Give an application_id or a job_id.')
      const posting = await ctx.store.getPosting(postingId)
      if (!posting) return refuse('No posting with that id.')
      facts = factsOf(posting)
      text = posting.description
      open = posting.active
    }
    const clean = postingText(text)
    return done({
      ...facts,
      still_open: open,
      posting: clean ? clean.slice(0, POSTING_CHARS) + (clean.length > POSTING_CHARS ? ' …(cut)' : '') : 'The posting has no text on file, only its title and link.',
    })
  },
}

const updateSearch: ChatTool = {
  name: 'update_search',
  description:
    "Change what they look for: target roles, seniority, work style, salary floor, must-have skills, places, companies and words to avoid, and how many picks find_jobs makes at a time. Give only what they asked to change. Lists are edited, never replaced: add_*/remove_* change just the entries named and keep the rest. remote_only true also sets their work style to remote. Saved to their profile file.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      add_target_roles: { ...STR_LIST, description: "Job titles as they'd appear on postings, e.g. 'Frontend Engineer'." },
      remove_target_roles: STR_LIST,
      seniority: { type: 'string', enum: SENIORITIES.filter(Boolean) },
      work_style: { type: 'string', enum: [...REMOTE_PREFERENCES] },
      salary_floor: { type: 'integer', description: 'Lowest yearly salary they want, as a plain number. 0 clears it.' },
      salary_currency: { type: 'string', description: 'With salary_floor: the currency code they named (USD, EUR…).' },
      add_must_have_skills: STR_LIST,
      remove_must_have_skills: STR_LIST,
      daily_target: { type: 'integer', description: 'How many picks find_jobs makes at a time.' },
      remote_only: { type: 'boolean' },
      add_locations: { ...STR_LIST, description: 'Places they want jobs in.' },
      remove_locations: STR_LIST,
      add_avoided_companies: { ...STR_LIST, description: 'Companies never to apply to.' },
      remove_avoided_companies: STR_LIST,
      add_avoided_keywords: { ...STR_LIST, description: "Words that rule a posting out, e.g. 'crypto'." },
      remove_avoided_keywords: STR_LIST,
    },
  },
  write: true,
  label: (args) => (routesOf('update_search', args).includes('update_search.settings') ? 'Updating your search' : 'Updating the roles you want'),
  run: async (args, ctx) => {
    const routes = routesOf('update_search', args)
    if (routes.includes('update_search.nothing')) return refuse('Nothing to change was given.')
    const pick = (fields: readonly string[]) => Object.fromEntries(fields.filter((field) => args[field] !== undefined).map((field) => [field, args[field]]))
    let changed: Changed = {}
    const adjusted: string[] = []
    try {
      if (routes.includes('update_search.settings')) {
        const outcome = settingsChange(pick(SETTINGS_FIELDS), ctx)
        changed = { ...changed, ...outcome.changed }
        adjusted.push(...outcome.adjusted)
      }
      if (routes.includes('update_search.targeting')) {
        changed = { ...changed, ...targetingChange({ ...pick(TARGETING_FIELDS), salary_currency: args.salary_currency, remote_only: args.remote_only }, ctx) }
      }
    } catch (error) {
      return refuse(`Couldn't save that to their profile file: ${(error as Error).message}`)
    }
    for (const [field, { before, after }] of Object.entries(changed)) ctx.notify?.(`${field}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`)
    return done({ changed, ...(adjusted.length ? { adjusted } : {}), ...(Object.keys(changed).length === 0 ? { unchanged: 'Already set that way.' } : {}) })
  },
}

const getProfile: ChatTool = {
  name: 'get_profile',
  description:
    "What's on file about them: profile facts (location, work authorization, notice, salary, links), their CV (summary, skills, every role and bullet) and what they want. Use it for questions about themselves or their CV, and before saying you don't know something about them.",
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  write: false,
  label: () => 'Reading your profile',
  run: async (_args, ctx) => done({ on_file: profileText(ctx.person) || 'Nothing on file yet.', wants: ctx.state.targeting ?? 'nothing set yet' }),
}

/** Two jobs in one call (facts and a note): both results, ok only if both were. */
function both(parts: Array<[string, ToolOutcome]>): ToolOutcome {
  if (parts.length === 1) return parts[0][1]
  const ok = parts.every(([, outcome]) => outcome.ok)
  return { ok, result: { ok, ...Object.fromEntries(parts.map(([key, outcome]) => [key, outcome.result])) } }
}

async function saveFacts(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const facts = ((Array.isArray(args.facts) ? args.facts : []) as Array<Record<string, unknown>>)
    .map((entry) => ({ key: str(entry.key), value: str(entry.value), currency: str(entry.currency) || null }))
    .filter((entry) => (FACT_KEYS as readonly string[]).includes(entry.key) && entry.value)
  const workAuth = ((Array.isArray(args.work_authorization) ? args.work_authorization : []) as Array<Record<string, unknown>>)
    .map((entry) => ({ country: str(entry.country), authorized: bool(entry.authorized), needsSponsorship: bool(entry.needs_sponsorship) }))
    .filter((entry) => entry.country)
  if (facts.length === 0 && workAuth.length === 0) return refuse('No facts given.')
  // The same guards as facts read from their answers: a salary is only a figure they said.
  const said = ctx.message ?? ''
  const vetted = vetLearned({ facts, workAuth }, said, [])
  const dropped = facts.filter((fact) => !vetted.facts.some((kept) => kept.key === fact.key)).map((fact) => `${fact.key}: not as they said it`)
  // A country they named in this message, or one the profile already names.
  const kept = { facts: vetted.facts, workAuth: workAuth.filter((row) => vetted.workAuth.some((entry) => entry.country) || said === '' || row.country) }
  const saved = keepFacts(ctx.person, kept)
  const refilled = (await refillWaiting(ctx.store, ctx.person, ctx.words).catch(() => []))
    .filter((entry) => entry.filled > 0)
    .map((entry) => ({ id: entry.id, application: `${entry.role} at ${entry.company}`, filled_now: entry.filled, ...(entry.left === 0 ? { ready_to_run: true } : { still_open: entry.left }) }))
  const failed = saved.filter((line) => /^Couldn't/.test(line))
  const ok = saved.length > failed.length
  return { ok, result: { ok, saved, ...(dropped.length ? { not_saved: dropped } : {}), ...(refilled.length ? { refilled_applications: refilled } : {}) } }
}

const remember: ChatTool = {
  name: 'remember',
  description:
    "Keep what they told you, the moment they say it; no confirmation needed. facts: what application forms ask about them (notice period, start date, salary expectation, degree, citizenship, where they live, relocation, links), and work_authorization per country; saved to their profile file, and applications waiting on such answers are re-filled right after. Never EEO or demographic answers. topic and note: anything else worth knowing in future conversations (preferences, plans, context they gave you, lessons learned), shown to you as MEMORY each turn; one note per topic, and writing an existing topic replaces it, so rewrite the whole note. Settings and target roles go through update_search instead.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      facts: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'value'],
          properties: {
            key: { type: 'string', enum: [...FACT_KEYS] },
            value: {
              type: 'string',
              description: "notice_period in days ('2 weeks' → '14'); dates YYYY-MM-DD; salaries a plain yearly number; yes/no facts 'yes' or 'no'; countries by name; the rest in their words.",
            },
            currency: { type: 'string', description: 'For a salary: the currency code they named, if they named one.' },
          },
        },
      },
      work_authorization: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['country'],
          properties: {
            country: { type: 'string' },
            authorized: { type: 'boolean', description: 'Can work there without a visa.' },
            needs_sponsorship: { type: 'boolean' },
          },
        },
      },
      topic: { type: 'string', description: "For a note: a short stable name, e.g. 'avoid-agencies' or 'relocation-plans'." },
      note: { type: 'string', description: "One or two plain sentences, under 400 characters. Dates in full with the year, reckoned from Now in ACCOUNT ('March 2027', not 'March')." },
    },
  },
  write: true,
  label: (args) => (routesOf('remember', args).includes('remember.facts') ? 'Saving that to your profile' : 'Making a note of that'),
  run: async (args, ctx) => {
    const routes = routesOf('remember', args)
    if (routes.includes('remember.nothing')) return refuse('Give facts about them, or a topic and a note to keep.')
    const parts: Array<[string, ToolOutcome]> = []
    if (routes.includes('remember.facts')) parts.push(['profile', await saveFacts(args, ctx)])
    if (routes.includes('remember.note')) {
      if (!str(args.topic)) parts.push(['note', refuse('A note needs a topic: a short stable name for what it is about.')])
      else {
        const saved = await rememberNote(ctx.chat, str(args.topic), str(args.note))
        parts.push(['note', saved.ok ? done({ topic: saved.topic }) : refuse(saved.message)])
      }
    }
    return both(parts)
  },
}

const forget: ChatTool = {
  name: 'forget',
  description: 'Delete a note that is wrong, outdated, or that they asked you to forget.',
  parameters: { type: 'object', additionalProperties: false, required: ['topic'], properties: { topic: { type: 'string' } } },
  write: true,
  label: () => 'Updating my notes',
  run: async (args, ctx) => {
    const removed = await forgetNote(ctx.chat, str(args.topic))
    return removed.ok ? done({ forgot: removed.topic }) : refuse(removed.message)
  },
}

const recall: ChatTool = {
  name: 'recall',
  description:
    "Look back. topic: read one memory note in full, for notes MEMORY lists by topic only. query: search everything said in this chat, ever (theirs and yours), by words, when they refer to something from before that isn't in the recent messages ('what did I say about Northwind?', 'that job you mentioned last week').",
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      topic: { type: 'string', description: 'A note topic from MEMORY.' },
      query: { type: 'string', description: 'The distinctive words to look for in the chat: a company, a role, a topic.' },
      before: { type: 'string', description: 'With query: only messages before this ISO date, optional.' },
    },
  },
  write: false,
  label: (args) => (routesOf('recall', args).includes('recall.search') ? 'Looking back through our chat' : 'Checking my notes'),
  run: async (args, ctx) => {
    const routes = routesOf('recall', args)
    if (routes.includes('recall.nothing')) return refuse('Give a topic from MEMORY, or words to search the chat for.')
    const parts: Array<[string, ToolOutcome]> = []
    if (routes.includes('recall.note')) {
      const topic = topicKey(str(args.topic))
      const note = (await ctx.chat.notes()).find((entry) => entry.topic === topic)
      parts.push(['note', note ? done({ topic, note: note.note, updated: note.updatedAt }) : refuse(`No note on "${topic}".`)])
    }
    if (routes.includes('recall.search')) {
      const hits = await ctx.chat.search(str(args.query), { before: str(args.before) || undefined })
      parts.push(['chat', done({ found: hits.length, messages: hits })])
    }
    return both(parts)
  },
}

export const TOOLS: ChatTool[] = [applications, apply, openQuestionsTool, answerQuestions, findJobs, readPosting, updateSearch, getProfile, remember, forget, recall]

/** The OpenAI-compatible `tools` array. */
export function toolSpecs(tools: ChatTool[] = TOOLS) {
  return tools.map((tool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
}
