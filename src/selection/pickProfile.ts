import { decide as realDecide } from '../ai/decide.js'
import type { AutopilotSettings } from '../settings.js'
import { relevance, type PoolJob, type TargetProfile } from './candidates.js'
import { matchQuestions, matchState, readMatch } from './match.js'
import type { PriorDecision } from './plan.js'
import { EMPTY_FEEDBACK, type FeedbackSignals } from './score.js'

/**
 * Which resume profile to apply under when the applicant names one job
 * themselves, outside a planned run. Decided the way selection decides it
 * (plan.ts), so a job gets the same CV however Autopilot comes to apply:
 *
 *   1. one profile                          → that one
 *   2. an earlier decision on this job, made on the same profiles and facts
 *      (the selection signature)            → that decision's profile
 *   3. Jev's match: the same questions and arithmetic (match.ts)
 *                                           → the best-scoring profile
 *   4. Jev not configured, failing, or this month's budget spent
 *                                           → the free local score's best (candidates.ts relevance)
 *   5. none of those                        → the first profile
 *
 * No minimum match here: they chose the job themselves. This only decides
 * which CV goes with it. Before this (Arkoo, 12-10) it was always the first
 * profile, so a data job could be tailored from the backend CV.
 */

export type ProfilePickSource = 'only' | 'earlier' | 'match' | 'relevance' | 'first'

export interface ProfilePick {
  profileId: string
  profileName: string
  source: ProfilePickSource
  /** Jev spend on the pick, USD. */
  costUsd: number
}

export interface ProfilePickInput {
  job: PoolJob
  /** The profiles Autopilot may apply under, with title families as the planner searches (titleFamilies.ts). */
  profiles: TargetProfile[]
  settings: Pick<AutopilotSettings, 'remoteOnly' | 'locations' | 'excludedKeywords' | 'excludedCompanies'>
  feedback?: FeedbackSignals
  /** An earlier selection decision on this job, if there is one. */
  prior: PriorDecision | null
  /** selectionSignature of the profiles and the applicant now. */
  signature: string
  /** False once this month's compute budget is spent: Jev isn't asked. */
  canAsk: boolean
}

export async function pickProfileForJob(input: ProfilePickInput, deps: { decide?: typeof realDecide } = {}): Promise<ProfilePick | null> {
  const { job, profiles, prior } = input
  if (profiles.length === 0) return null
  const pick = (profileId: string, source: ProfilePickSource, costUsd = 0): ProfilePick => ({
    profileId,
    profileName: profiles.find((profile) => profile.id === profileId)?.name ?? '',
    source,
    costUsd,
  })
  if (profiles.length === 1) return pick(profiles[0].id, 'only')

  // The planner reuses a score made on the same basis; so does this.
  if (prior && prior.signature === input.signature && prior.matchScore != null && prior.profileId && profiles.some((profile) => profile.id === prior.profileId)) {
    return pick(prior.profileId, 'earlier')
  }

  let costUsd = 0
  if (input.canAsk) {
    const decide = deps.decide ?? realDecide
    const questions = matchQuestions(profiles)
    const result = await decide(matchState(job, profiles), questions, {
      onUsage: (usage) => {
        costUsd += usage.costUsd
      },
    })
    if (result.ok) {
      const best = readMatch(profiles, questions, result.answers as Record<string, unknown>).best
      if (best) return pick(best.profileId, 'match', costUsd)
    }
  }

  const local = relevance(job, profiles, input.settings, input.feedback ?? EMPTY_FEEDBACK)
  if (local) return pick(local.profileId, 'relevance', costUsd)
  return pick(profiles[0].id, 'first', costUsd)
}
