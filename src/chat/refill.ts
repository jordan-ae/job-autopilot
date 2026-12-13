import { fillAnswers, unansweredRequired } from '../plan/answers.js'
import type { Store } from '../store/types.js'
import type { ApplyQuestion } from '../types.js'
import { deduceFromTheirAnswers, type WordsModel } from './answers.js'
import type { Person } from './person.js'

/**
 * After they tell the chat something, every application waiting on answers
 * is checked again against everything on file: first the resolver (a fact
 * they just saved answers "notice period" on every form), then, with a
 * model, a deduction from what they said in their own words for questions
 * worded differently. One with nothing required left is ready to run again.
 * Nothing is invented: the same guards as their own answers (answers.ts).
 */

export interface Refilled {
  id: string
  company: string
  role: string
  /** Questions answered now. */
  filled: number
  /** Required ones still open. */
  left: number
}

export async function refillWaiting(store: Store, person: Person, model: Pick<WordsModel, 'refine'> | null, limit = 10): Promise<Refilled[]> {
  const applicant = person.applicant
  const waiting = (await store.listAttempts(applicant.userId)).filter((attempt) => attempt.status === 'needs_input').slice(0, limit)
  const out: Refilled[] = []
  for (const attempt of waiting) {
    const posting = await store.getPosting(attempt.job_id)
    const company = posting?.company ?? ''
    const open = attempt.pending_questions.filter((question) => question.answer == null)
    if (open.length === 0) continue
    const context = { job: { id: attempt.job_id, location: posting?.location ?? '', foundOn: posting?.found_on ?? null }, resume: applicant.resume, overrides: applicant.overrides }
    const resolved = fillAnswers(open, applicant.profile, company, context)
    const answers = new Map<string, ApplyQuestion['answer']>()
    for (const question of resolved) if (question.answer != null && question.answer !== '') answers.set(question.id, question.answer)
    const rest = open.filter((question) => !answers.has(question.id) && !question.kind && !question.manual && question.type !== 'file')
    if (model && rest.length) {
      try {
        const deduced = await deduceFromTheirAnswers(person, rest, { company, role: posting?.role ?? '' }, model)
        for (const [id, answer] of Object.entries(deduced)) answers.set(id, answer)
      } catch {
        // A model that fails leaves those questions open, as they were.
      }
    }
    if (answers.size === 0) continue
    const saved = await store.answerAttempt(attempt.id, [...answers].map(([id, answer]) => ({ id, answer })))
    if (!saved) continue
    out.push({ id: attempt.id, company, role: posting?.role ?? '', filled: answers.size, left: unansweredRequired(saved.attempt.pending_questions).length })
  }
  return out
}
