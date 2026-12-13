import { applicantMaterial } from '../fields/agent.js'
import { startOfLocalDay, type AutopilotSettings } from '../settings.js'
import type { PoolJob } from '../selection/candidates.js'
import type { Store } from '../store/types.js'
import type { Person } from './person.js'
import { describeAttempt, MOVING, SETTLED, type ApplicationNow } from './status.js'

/**
 * What the agent knows at the start of a turn (prompt.ts renders it as
 * ACCOUNT): the session it runs in, their search, what waits on them, and
 * what is on their profile. Read fresh every turn; tool results are newer.
 */

/** What a run in this session may do. Picked when the chat starts (--rehearse, --submit); the chat cannot change it. */
export type SessionMode = 'dry_run' | 'rehearse' | 'submit'

export interface Targeting {
  titles: string[]
  seniority: string
  remote: string
  salaryFloor: number | null
  currency: string
}

export interface ChatState {
  mode: SessionMode
  settings: AutopilotSettings
  targeting: Targeting | null
  counts: { needsAnswers: number; needsGo: number; finishYourself: number; sentToday: number }
  /** Every application not settled (status.ts SETTLED), newest first. */
  applications: ApplicationNow[]
  /** Their profile and CV, as the agent may quote it. */
  knowledge: string
  /** Postings loaded for find_jobs (--jobs). */
  pool: number
}

const KNOWLEDGE_CHARS = 2500

export async function chatState(input: { store: Store; person: Person; mode: SessionMode; jobs: PoolJob[]; now?: Date }): Promise<ChatState> {
  const { store, person } = input
  const applicant = person.applicant
  const now = input.now ?? new Date()
  const attempts = (await store.listAttempts(applicant.userId)).sort((a, b) => b.created_at.localeCompare(a.created_at))
  const dayStart = startOfLocalDay(now, applicant.settings.timezone).getTime()
  const described = await Promise.all(attempts.slice(0, 60).map((attempt) => describeAttempt(store, attempt)))
  const counts = { needsAnswers: 0, needsGo: 0, finishYourself: 0, sentToday: 0 }
  for (const [index, app] of described.entries()) {
    if (app.standing === 'needs_answers') counts.needsAnswers++
    if (app.standing === 'needs_go') counts.needsGo++
    if (app.standing === 'finish_yourself') counts.finishYourself++
    const sentAt = attempts[index].submitted_at
    if (app.standing === 'sent' && sentAt && Date.parse(sentAt) >= dayStart) counts.sentToday++
  }
  const wants = applicant.targeting[0]
  return {
    mode: input.mode,
    settings: applicant.settings,
    targeting: wants
      ? {
          titles: [...new Set(applicant.targeting.flatMap((entry) => entry.targetTitles))],
          seniority: wants.seniority,
          remote: wants.remotePreference,
          salaryFloor: wants.salaryFloor,
          currency: wants.salaryFloorCurrency,
        }
      : null,
    counts,
    applications: described.filter((app) => !app.standing || !SETTLED.has(app.standing) || MOVING.has(app.standing)),
    knowledge: profileText(person).slice(0, KNOWLEDGE_CHARS),
    pool: input.jobs.length,
  }
}

/** Their profile and CV in plain lines: the same material the form agent answers from. */
export function profileText(person: Person): string {
  const applicant = person.applicant
  const ctx = { profile: applicant.profile, company: '', resume: applicant.resume, overrides: applicant.overrides }
  const head = [`Name: ${applicant.profile.full_name}`, applicant.profile.email ? `Email: ${applicant.profile.email}` : ''].filter(Boolean).join('\n')
  return `${head}\n${applicantMaterial(ctx)}`.trim()
}
