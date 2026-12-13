import type { Attempt } from '../attempt.js'
import type { Store } from '../store/types.js'
import type { ChatMessage, TraceEntry } from './types.js'

/**
 * Where an application stands, read from its attempt as it is now: the one
 * status the chat knows. ACCOUNT, every tool result and the history all say
 * it with these words, so the agent never has two versions to choose
 * between. In Arkoo, old updates in the history said "queued" and "being
 * filled" long after it stopped being true, and the agent believed them over
 * the account; here a past reply is shown with its applications' status now.
 *
 * Nothing here is written by a model.
 */

export type Standing =
  | 'with_browser'
  | 'ready'
  | 'needs_answers'
  | 'needs_go'
  | 'checked'
  | 'finish_yourself'
  | 'unconfirmed'
  | 'sent'
  | 'skipped'
  | 'failed'

const WORDS: Record<Standing, string> = {
  with_browser: 'in progress: a browser run holds it right now',
  ready: 'ready to run: nothing runs it until they say send',
  needs_answers: 'waiting on their answers',
  needs_go: 'filled and checked, waiting for their go to send',
  checked: 'filled and checked in a dry run or rehearsal, stopped before submit: nothing was sent',
  finish_yourself: 'handed back for them to finish on the employer\'s site',
  unconfirmed: 'submit pressed, not confirmed: they should check their email or the employer\'s site before applying again',
  sent: 'sent',
  skipped: 'skipped',
  failed: 'not sent: the run failed',
}

/** The statuses that can still move without them. */
export const MOVING: ReadonlySet<Standing> = new Set(['with_browser'])

/** Done with: nothing more to do or say about it unless they ask. */
export const SETTLED: ReadonlySet<Standing> = new Set(['sent', 'skipped', 'failed'])

export function standingOf(attempt: Pick<Attempt, 'status' | 'executor'>): Standing | null {
  switch (attempt.status) {
    case 'preparing':
    case 'submitting':
      return 'with_browser'
    case 'queued':
    case 'ready':
      return 'ready'
    case 'needs_input':
      return 'needs_answers'
    case 'awaiting_approval':
      // The browser's: the submit policy held it for their go. Assisted: a
      // dry run or rehearsal that stopped before submit.
      return attempt.executor === 'browser' ? 'needs_go' : 'checked'
    case 'blocked':
      return 'finish_yourself'
    case 'unconfirmed':
      return 'unconfirmed'
    case 'submitted':
      return 'sent'
    case 'abandoned':
      return 'skipped'
    case 'failed':
      return 'failed'
    default:
      return null
  }
}

export function standingWords(standing: Standing | null, rawStatus = 'unknown'): string {
  return standing ? WORDS[standing] : rawStatus.replace(/_/g, ' ')
}

/** The attempt's status in words: what the agent and the chat say about it. */
export function statusWords(attempt: Pick<Attempt, 'status' | 'executor'>): string {
  return standingWords(standingOf(attempt), attempt.status)
}

/** One application as the chat reads it now. */
export interface ApplicationNow {
  id: string
  company: string
  role: string
  url: string
  standing: Standing | null
  status: string
  /** Why it stopped, when it did (a gate's code or the run's reason). */
  why: string
  createdAt: string
}

export async function describeAttempt(store: Store, attempt: Attempt): Promise<ApplicationNow> {
  const posting = await store.getPosting(attempt.job_id)
  const standing = standingOf(attempt)
  return {
    id: attempt.id,
    company: posting?.company ?? '',
    role: posting?.role ?? '',
    url: posting?.apply_url ?? attempt.target_url,
    standing,
    status: standingWords(standing, attempt.status),
    why: (attempt.error || attempt.blocked_reason || '').slice(0, 300),
    createdAt: attempt.created_at,
  }
}

/** The applications a stretch of conversation mentions, read now. Never throws. */
export async function applicationsNow(store: Store, userId: string, ids: string[]): Promise<Map<string, ApplicationNow>> {
  const out = new Map<string, ApplicationNow>()
  for (const id of [...new Set(ids)].slice(0, 40)) {
    try {
      const attempt = await store.getAttempt(id)
      if (attempt && attempt.client_key === userId) out.set(id, await describeAttempt(store, attempt))
    } catch {
      // A read that fails leaves it out; the history then says its status is unknown.
    }
  }
  return out
}

/** The applications a turn's tool calls started, sent or touched: their ids, from the calls and the results. */
export function applicationsOf(trace: TraceEntry[]): string[] {
  const ids: string[] = []
  for (const entry of trace) {
    if (!entry.ok || (entry.name !== 'apply' && entry.name !== 'answer_questions')) continue
    if (typeof entry.args.application_id === 'string') ids.push(entry.args.application_id)
    for (const match of entry.result.matchAll(/"application_id":"([^"]+)"/g)) ids.push(match[1])
  }
  return [...new Set(ids)]
}

/** Every application a reply is about. */
export function applicationIdsOf(row: Pick<ChatMessage, 'payload'>): string[] {
  const listed = row.payload?.applications
  return Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string') : []
}
