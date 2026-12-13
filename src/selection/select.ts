import type { Applicant } from '../applicant.js'
import type { decide } from '../ai/decide.js'
import { env } from '../config.js'
import { monthlyComputeSpend } from '../executor/deps.js'
import { countryFromLocation } from '../fields/countries.js'
import { agentStartFrom } from '../navigator/start.js'
import { postingRef } from '../posting.js'
import { effectiveMode } from '../settings.js'
import type { Store } from '../store/types.js'
import { trackedKey, type History, type PoolJob, type Route, type TargetProfile } from './candidates.js'
import type { Applicant as EligibilityFacts } from './eligibility.js'
import { pickProfileForJob, type ProfilePick } from './pickProfile.js'
import { planSelection, selectionSignature, type Plan } from './plan.js'
import { defaultTitleExpandDeps, withTitleFamilies, type TitleExpandDeps } from './titleFamilies.js'

/**
 * Selection wired to a Store: which of a list of postings Autopilot would
 * apply to next, for this applicant, and why it passed over the rest. The
 * planner itself (plan.ts) is pure; this gathers its inputs.
 */

/** What one browser-agent application is expected to cost, for the budget. */
export const AGENT_ESTIMATE_USD = 0.25

/** How a posting would be carried. There is no ATS API route in this package. */
export function routeOf(job: Pick<PoolJob, 'ats' | 'ats_job_id' | 'apply_url' | 'description'>): Route {
  if (postingRef(job)) return 'fill'
  return agentStartFrom(job.apply_url ?? '', job.description ?? '').kind === 'walled' ? 'walled' : 'agent'
}

/** Country of residence (stated, else read from the location), citizenship, per-country authorization. */
export function eligibilityFacts(applicant: Applicant): EligibilityFacts {
  const stated = (applicant.profile.country ?? '').trim().toUpperCase()
  return {
    country: /^[A-Z]{2}$/.test(stated) ? stated : countryFromLocation(applicant.profile.location),
    citizenship: applicant.profile.citizenship ?? [],
    workAuthorizations: applicant.profile.work_authorizations ?? [],
  }
}

/** A posting from a jobs file, with blanks where it says nothing. */
export function poolJob(raw: Partial<PoolJob> & { apply_url: string }, index = 0): PoolJob {
  const ref = postingRef({ ats: raw.ats ?? '', ats_job_id: raw.ats_job_id ?? '', apply_url: raw.apply_url })
  return {
    id: raw.id ?? `job-${index + 1}`,
    company: raw.company ?? '',
    role: raw.role ?? '',
    location: raw.location ?? '',
    employment_type: raw.employment_type ?? '',
    is_remote: raw.is_remote ?? /\bremote\b/i.test(raw.location ?? ''),
    salary_min: raw.salary_min ?? null,
    salary_max: raw.salary_max ?? null,
    salary_currency: raw.salary_currency ?? null,
    tags: raw.tags ?? null,
    short_description: raw.short_description ?? (raw.description ?? '').slice(0, 400),
    description: raw.description ?? null,
    posted_at: raw.posted_at ?? new Date().toISOString(),
    apply_url: raw.apply_url,
    ats: ref?.ats ?? raw.ats ?? '',
    ats_job_id: ref ? `${ref.board}:${ref.jobId}` : (raw.ats_job_id ?? ''),
    found_on: raw.found_on ?? null,
    ...(raw.found_for ? { found_for: raw.found_for } : {}),
  }
}

export async function selectJobs(input: {
  store: Store
  applicant: Applicant
  jobs: PoolJob[]
  /** How many to pick. Default: the applicant's daily target. */
  wanted?: number
  now?: Date
  decide?: typeof decide
  /** Related titles for the targets (titleFamilies.ts). Default: the fixed families, plus the LLM when one is configured. */
  titles?: TitleExpandDeps
}): Promise<Plan> {
  const { store, applicant } = input
  const now = input.now ?? new Date()
  const profiles = targetProfiles(applicant)
  if (profiles.length === 0) throw new Error('the profile has no "targeting": say what to look for first')
  // Search by what the targets mean, not their exact words. The signature
  // stays on the saved targets: related titles are search-only.
  const searchProfiles = await withTitleFamilies(profiles, input.titles ?? defaultTitleExpandDeps)

  const attempts = await store.listAttempts(applicant.userId)
  const postings = new Map<string, { company: string; role: string }>()
  for (const attempt of attempts) {
    const posting = await store.getPosting(attempt.job_id)
    if (posting) postings.set(attempt.job_id, posting)
  }
  const since = new Date(now.getTime() - 180 * 86_400_000)
  const history: History = {
    attemptedJobIds: new Set(attempts.map((attempt) => attempt.job_id)),
    attemptedKeys: new Set(
      attempts
        .filter((attempt) => attempt.status !== 'failed')
        .map((attempt) => postings.get(attempt.job_id))
        .filter((posting): posting is { company: string; role: string } => Boolean(posting))
        .map((posting) => trackedKey(posting.company, posting.role)),
    ),
    trackedJobIds: new Set(),
    trackedKeys: new Set(),
    hiddenJobIds: new Set(),
    companyApplications: attempts
      .filter((attempt) => attempt.status === 'submitted' && attempt.submitted_at && Date.parse(attempt.submitted_at) >= since.getTime())
      .map((attempt) => ({ company: postings.get(attempt.job_id)?.company ?? '', at: attempt.submitted_at! })),
  }
  const facts = eligibilityFacts(applicant)
  const sent = attempts.filter((attempt) => attempt.status === 'submitted').length
  return planSelection(
    {
      now,
      applicant: facts,
      settings: applicant.settings,
      profiles: searchProfiles,
      jobs: input.jobs,
      history,
      wanted: input.wanted ?? applicant.settings.dailyTarget,
      mode: effectiveMode(applicant.settings, sent).mode,
      budget: { budgetUsd: env.autopilotMonthlyBudgetUsd, spentUsd: await monthlyComputeSpend(store, applicant.userId, now), agentEstimateUsd: AGENT_ESTIMATE_USD },
      caps: { perCompany30d: env.autopilotCompanyCap },
      routeOf,
      signature: selectionSignature(profiles, facts),
    },
    input.decide ? { decide: input.decide } : {},
  )
}

/** The applicant's resume profiles as selection reads them. */
function targetProfiles(applicant: Applicant): TargetProfile[] {
  return applicant.targeting.map(({ id, name, ...targeting }) => ({ id, name, targeting }))
}

/**
 * The profile to apply under when the applicant names one job themselves
 * (outside a planned run): pickProfileForJob (pickProfile.ts) on the same
 * profiles, title families and budget a selection run reads. Null when the
 * applicant has no targeting profile.
 */
export async function profileForJob(input: {
  store: Store
  applicant: Applicant
  job: PoolJob
  now?: Date
  decide?: typeof decide
  titles?: TitleExpandDeps
}): Promise<ProfilePick | null> {
  const { store, applicant, job } = input
  const now = input.now ?? new Date()
  const profiles = targetProfiles(applicant)
  if (profiles.length < 2) return pickProfileForJob({ job, profiles, settings: applicant.settings, prior: null, signature: '', canAsk: false })
  const searchProfiles = await withTitleFamilies(profiles, input.titles ?? defaultTitleExpandDeps)
  const spent = await monthlyComputeSpend(store, applicant.userId, now)
  return pickProfileForJob(
    {
      job,
      profiles: searchProfiles,
      settings: applicant.settings,
      prior: null,
      signature: selectionSignature(profiles, eligibilityFacts(applicant)),
      canAsk: spent < env.autopilotMonthlyBudgetUsd,
    },
    input.decide ? { decide: input.decide } : {},
  )
}
