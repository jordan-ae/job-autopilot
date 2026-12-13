import { fingerprintQuestion } from '../fields/text.js'
import type { Store } from '../store/types.js'
import type { ApplyQuestion, ApplyQuestionType } from '../types.js'

/**
 * Every question the applicant's applications are waiting on, merged and
 * grouped, so the chat can ask a few at a time in plain words instead of one
 * form at a time: the applicant answers in their own words, and the agent
 * fills each form from them (answers.ts).
 *
 * The same question on several forms ("When could you start?") is asked
 * once. A question about one company ("Why Northwind?", "Do you know anyone
 * at Globex?") stays one per application. Questions only the applicant can
 * answer on the form itself (consent, EEO, files, in-person) are left out.
 */

export type Topic = 'availability' | 'work_rights' | 'education' | 'pay' | 'checks' | 'experience' | 'motivation' | 'connections' | 'other'

/** Asked in this order: quick facts first, stories after. */
export const TOPICS: Array<{ id: Topic; title: string }> = [
  { id: 'availability', title: 'When you could start' },
  { id: 'work_rights', title: 'Work rights and visas' },
  { id: 'education', title: 'Education' },
  { id: 'pay', title: 'Pay expectations' },
  { id: 'checks', title: 'Checks and conditions' },
  { id: 'connections', title: 'People you know at these companies' },
  { id: 'experience', title: 'Your experience, in your words' },
  { id: 'motivation', title: 'Why these roles' },
  { id: 'other', title: 'A few more' },
]

const TOPIC_WORDS: Array<[Topic, RegExp]> = [
  ['work_rights', /\b(visa|sponsor\w*|authori[sz]ed to work|eligible to work|right to work|work permit|citizen\w*|immigration|relocat\w*)\b/],
  // "start", not "start-ups": "What kind of start-ups have you worked at?" is not about availability.
  ['availability', /\b(start(?![\s-]?ups?\b)|notice period|available|availability|earliest|when (?:could|can|would) you join)\b/],
  ['education', /\b(degree|bachelor\w*|master\w*|phd|diploma|education|graduat\w*|student|university|college|school)\b/],
  ['pay', /\b(salary|compensation|pay|rate|expectations?|remuneration|wage|ctc)\b/],
  ['checks', /\b(drug|background check|references?|criminal|screening|consent to|agree to|willing to)\b/],
  ['connections', /\b(worked for|know anyone|referr\w*|relative|family member|currently employed|former employee|previously applied)\b/],
  ['motivation', /\b(why (?:do you|are you|this|us|join|our)|interest\w* you|attract\w*|excites? you|what draws|about this role|motivat\w*|cover letter)\b/],
  ['experience', /\b(tell us|describe|example|project|experience|how do you|walk us|incident|proud|challenge|years of|worked (?:at|in|on|with))\b/],
]

export function topicOf(question: Pick<ApplyQuestion, 'label' | 'description'>): Topic {
  const text = `${question.label} ${question.description ?? ''}`.toLowerCase()
  for (const [topic, pattern] of TOPIC_WORDS) if (pattern.test(text)) return topic
  return 'other'
}

/** One question as one form asks it. */
export interface Ask {
  attemptId: string
  questionId: string
  company: string
  role: string
  label: string
  type: ApplyQuestionType
  options?: string[]
  description?: string
}

/** One question to put to the applicant, wherever it's asked. */
export interface OpenQuestion {
  /** Stable for this set of applications: what answer_questions takes as keys. */
  key: string
  topic: Topic
  /** The wording to show (the first form's). */
  label: string
  type: ApplyQuestionType
  asks: Ask[]
  /** About one company: answered for that application only. */
  perCompany: boolean
}

export interface QuestionGroup {
  topic: Topic
  title: string
  questions: OpenQuestion[]
}

export interface WaitingAttempt {
  id: string
  company: string
  role: string
  pending: ApplyQuestion[]
}

/** The applicant's own to answer on the form: never asked in the chat. */
export const onTheForm = (question: ApplyQuestion) => Boolean(question.kind || question.manual || question.type === 'file')

/** Merge the same question across forms; keep company questions apart; group by topic. Pure. */
export function groupOpenQuestions(attempts: WaitingAttempt[]): QuestionGroup[] {
  const byKey = new Map<string, OpenQuestion>()
  for (const attempt of attempts) {
    for (const question of attempt.pending) {
      if (onTheForm(question)) continue
      const topic = topicOf(question)
      const mentionsCompany = !!attempt.company && question.label.toLowerCase().includes(attempt.company.toLowerCase().split(/\s+/)[0] ?? '')
      const perCompany = topic === 'motivation' || topic === 'connections' || mentionsCompany
      const base = fingerprintQuestion(question.label, attempt.company)
      const key = perCompany ? `${base}|${attempt.id}` : base
      const ask: Ask = {
        attemptId: attempt.id,
        questionId: question.id,
        company: attempt.company,
        role: attempt.role,
        label: question.label,
        type: question.type,
        ...(question.options?.length ? { options: question.options } : {}),
        ...(question.description ? { description: question.description } : {}),
      }
      const held = byKey.get(key)
      if (held) held.asks.push(ask)
      else byKey.set(key, { key, topic, label: question.label, type: question.type, asks: [ask], perCompany })
    }
  }
  return TOPICS.map(({ id, title }) => ({ topic: id, title, questions: [...byKey.values()].filter((question) => question.topic === id) })).filter(
    (group) => group.questions.length > 0,
  )
}

/** The applicant's applications waiting on answers, oldest first, with their open questions. */
export async function waitingAttempts(store: Store, userId: string): Promise<WaitingAttempt[]> {
  const attempts = (await store.listAttempts(userId)).filter((attempt) => attempt.status === 'needs_input').sort((a, b) => a.created_at.localeCompare(b.created_at))
  const out: WaitingAttempt[] = []
  for (const attempt of attempts.slice(0, 50)) {
    const posting = await store.getPosting(attempt.job_id)
    out.push({
      id: attempt.id,
      company: posting?.company ?? '',
      role: posting?.role ?? '',
      pending: (attempt.pending_questions ?? []).filter((question) => question.answer == null),
    })
  }
  return out
}

export async function openQuestions(store: Store, userId: string): Promise<QuestionGroup[]> {
  return groupOpenQuestions(await waitingAttempts(store, userId))
}
