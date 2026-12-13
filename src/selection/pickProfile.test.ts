import { describe, expect, it, vi } from 'vitest'
import type { decide } from '../ai/decide.js'
import { FIXTURE_PROFILES, FIXTURE_SETTINGS, fakeJev, job } from './fixtures.js'
import { pickProfileForJob, type ProfilePickInput } from './pickProfile.js'
import type { PriorDecision } from './plan.js'

/**
 * The profile a one-job apply goes out under is the one selection would
 * choose, not always the first: a data job is not tailored from the backend CV.
 */

const [BACKEND, DATA] = FIXTURE_PROFILES
const dataJob = () =>
  job({
    role: 'Data Engineer',
    tags: ['python', 'sql', 'airflow'],
    short_description: 'Build our data pipelines.',
    description: 'We hire from anywhere in the world. You will build Python and SQL pipelines on Airflow.',
  })

function input(over: Partial<ProfilePickInput> = {}): ProfilePickInput {
  return { job: dataJob(), profiles: FIXTURE_PROFILES, settings: FIXTURE_SETTINGS, prior: null, signature: 'sig-1', canAsk: true, ...over }
}

function prior(over: Partial<PriorDecision> = {}): PriorDecision {
  return {
    decision: 'reserve',
    reasonCode: null,
    matchScore: 0.8,
    confidence: 0.9,
    factors: {},
    profileId: BACKEND.id,
    reason: '',
    signature: 'sig-1',
    decidedAt: new Date().toISOString(),
    ...over,
  }
}

describe('pickProfileForJob', () => {
  it('picks the profile that fits the job, not the first one', async () => {
    const pick = await pickProfileForJob(input(), { decide: fakeJev() })
    expect(pick).toMatchObject({ profileId: DATA.id, profileName: 'Data', source: 'match' })
    expect(pick!.costUsd).toBeGreaterThan(0)

    const backend = await pickProfileForJob(input({ job: job() }), { decide: fakeJev() })
    expect(backend).toMatchObject({ profileId: BACKEND.id, source: 'match' })
  })

  it('takes the only profile without asking Jev', async () => {
    const spy = vi.fn(fakeJev())
    const pick = await pickProfileForJob(input({ profiles: [BACKEND] }), { decide: spy as unknown as typeof decide })
    expect(pick).toMatchObject({ profileId: BACKEND.id, source: 'only', costUsd: 0 })
    expect(spy).not.toHaveBeenCalled()
  })

  it('has nothing to pick with no profile', async () => {
    expect(await pickProfileForJob(input({ profiles: [] }), { decide: fakeJev() })).toBeNull()
  })

  it('keeps an earlier decision on the same basis, as selection does', async () => {
    const spy = vi.fn(fakeJev())
    const pick = await pickProfileForJob(input({ prior: prior() }), { decide: spy as unknown as typeof decide })
    expect(pick).toMatchObject({ profileId: BACKEND.id, source: 'earlier' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('decides again once the profiles or facts changed, or the earlier one had no score', async () => {
    for (const earlier of [prior({ signature: 'sig-0' }), prior({ matchScore: null }), prior({ profileId: 'deleted-profile' })]) {
      const pick = await pickProfileForJob(input({ prior: earlier }), { decide: fakeJev() })
      expect(pick).toMatchObject({ profileId: DATA.id, source: 'match' })
    }
  })

  it("falls back to the free local score when Jev can't answer or the budget is spent", async () => {
    const notConfigured = (async () => ({ ok: false, reason: 'not_configured', message: 'TYPESAFE_API_KEY is not set' })) as unknown as typeof decide
    expect(await pickProfileForJob(input(), { decide: notConfigured })).toMatchObject({ profileId: DATA.id, source: 'relevance' })

    const spy = vi.fn(fakeJev())
    const spent = await pickProfileForJob(input({ canAsk: false }), { decide: spy as unknown as typeof decide })
    expect(spent).toMatchObject({ profileId: DATA.id, source: 'relevance', costUsd: 0 })
    expect(spy).not.toHaveBeenCalled()
  })

  it('uses the first profile when nothing else can tell', async () => {
    const pick = await pickProfileForJob(input({ job: job({ role: 'Pastry Chef', tags: [], description: 'Bake.' }), canAsk: false }), { decide: fakeJev() })
    expect(pick).toMatchObject({ profileId: BACKEND.id, source: 'first' })
  })
})
