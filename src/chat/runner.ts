import { executorDeps, type RunOptions } from '../executor/deps.js'
import { runClaimedAttempt } from '../executor/run.js'
import type { Store } from '../store/types.js'
import type { Person } from './person.js'
import { standingOf, statusWords, type Standing } from './status.js'

/**
 * One application run in the browser, now, in the session's mode: what the
 * chat's apply tool calls. The executor does the work (src/executor); this
 * claims the attempt, runs it with the applicant as they are on file at this
 * moment (answers given earlier in the chat included), and says where it
 * ended, in the status words the chat uses everywhere.
 */

export interface RunResult {
  ok: boolean
  /** Where it stands after the run (status.ts), and that in words. */
  standing: Standing | null
  status: string
  /** Why it stopped short, when it did: the run's own reason, never a model's. */
  why?: string
  /** Required questions it is now waiting on. */
  questions?: number
  /** What the employer's page said after the press, when it was pressed. */
  confirmation?: string
  error?: string
}

export type RunApplication = (attemptId: string) => Promise<RunResult>

export interface RunnerOptions extends Omit<RunOptions, 'store' | 'applicant'> {
  store: Store
  person: Person
  /** Shown before the browser starts, and after it ends. */
  onStart?: (attemptId: string, company: string, role: string) => void
}

export function browserRunner(options: RunnerOptions): RunApplication {
  const { store, person, onStart, ...run } = options
  return async (attemptId) => {
    // Read the applicant now: what they said a minute ago in the chat is on it.
    const deps = executorDeps({ ...run, store, applicant: person.applicant })
    await store.recoverStale(deps.maxRuns)
    const claimed = await store.claimAttempt(attemptId, deps.owner, deps.leaseSeconds)
    if (!claimed) {
      const attempt = await store.getAttempt(attemptId)
      return { ok: false, standing: attempt ? standingOf(attempt) : null, status: attempt ? statusWords(attempt) : 'unknown', error: attempt ? 'It is not ready to run.' : 'No application with that id.' }
    }
    const posting = await store.getPosting(claimed.job_id)
    onStart?.(attemptId, posting?.company ?? '', posting?.role ?? '')
    try {
      const report = await runClaimedAttempt(claimed, deps)
      const after = (await store.getAttempt(attemptId)) ?? claimed
      const why = [report.reason, report.error].filter(Boolean).join(': ').slice(0, 400)
      return {
        ok: true,
        standing: standingOf(after),
        status: statusWords(after),
        ...(why && after.status !== 'submitted' ? { why } : {}),
        ...(after.pending_questions.length ? { questions: after.pending_questions.length } : {}),
        ...(after.confirmation ? { confirmation: after.confirmation.slice(0, 300) } : {}),
      }
    } catch (error) {
      const after = await store.getAttempt(attemptId)
      return { ok: false, standing: after ? standingOf(after) : null, status: after ? statusWords(after) : 'unknown', error: (error as Error).message.slice(0, 300) }
    }
  }
}
