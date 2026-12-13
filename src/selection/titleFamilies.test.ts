import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../settings.js'
import { matchesRelated, relevance, titleSearchPatterns } from './candidates.js'
import { job, profile } from './fixtures.js'
import { expandTargetTitles, familyTitles, resetTitleCache, withTitleFamilies } from './titleFamilies.js'

/**
 * Searching by what the targets mean: "Mobile, Fullstack, iOS, Frontend,
 * Backend" is a search for mobile developers, full-stack and software
 * engineers, and "Kotlin Developer" is a mobile developer.
 */

const TARGETS = ['Mobile', 'Fullstack', 'iOS', 'Frontend', 'backend']
const noModel = { related: vi.fn(async (): Promise<string[]> => Promise.reject(new Error('down'))) }
const wide = () => profile('p1', { targetTitles: TARGETS, mustHaveSkills: [], niceToHaveSkills: [], seniority: '' })

beforeEach(() => resetTitleCache())

describe('role families', () => {
  it('knows the kinds of job behind short targets', () => {
    expect(familyTitles(TARGETS)).toEqual(
      expect.arrayContaining(['Kotlin Developer', 'Swift Developer', 'React Native Developer', 'Software Engineer', 'Fullstack Engineer', 'Backend Developer', 'Frontend Engineer']),
    )
  })

  it("keeps the applicant's own titles first, adds the model's, drops seniority and repeats", async () => {
    const deps = { related: vi.fn(async () => ['Senior Android Engineer', 'Kotlin Developer', 'x'.repeat(80)]) }
    const titles = await expandTargetTitles(['Mobile'], deps)
    expect(titles[0]).toBe('Mobile')
    expect(titles).toContain('Android Engineer')
    expect(titles.filter((title) => title === 'Kotlin Developer')).toHaveLength(1)
    expect(titles.some((title) => title.length > 48)).toBe(false)
  })

  it('works without the model, and asks it once a day per target set', async () => {
    expect(await expandTargetTitles(TARGETS, noModel)).toContain('Kotlin Developer')
    const deps = { related: vi.fn(async () => ['Swift Engineer']) }
    await expandTargetTitles(['iOS'], deps)
    await expandTargetTitles(['ios'], deps)
    expect(deps.related).toHaveBeenCalledTimes(1)
  })
})

describe('the planner searching by family', () => {
  it('finds the roles word-for-word matching missed, and only those', async () => {
    const [p] = await withTitleFamilies([wide()], noModel)
    expect(p.targeting.targetTitles).toEqual(TARGETS) // saved targets untouched
    const fits = (role: string) => relevance(job({ role, tags: [] }), [p], { ...DEFAULT_SETTINGS, remoteOnly: true }) !== null
    expect(fits('Kotlin Developer')).toBe(true)
    expect(fits('Senior Software Engineer')).toBe(true)
    expect(fits('Android Engineer II')).toBe(true)
    expect(fits('Fullstack Developer')).toBe(true) // their own word, as before
    // Half of a related title is not enough.
    expect(fits('Software Sales Manager')).toBe(false)
    expect(fits('Product Manager')).toBe(false)
    expect(fits('Build Engineer')).toBe(false)
  })

  it('loads the pool by every word of a related title, in order', async () => {
    const [p] = await withTitleFamilies([wide()], noModel)
    const patterns = titleSearchPatterns([p])
    expect(patterns).toEqual(expect.arrayContaining(['%kotlin%developer%', '%software%engineer%', '%full%stack%developer%', '%mobile%']))
    // No two-letter word on its own: '%go%' would load every "Category Manager".
    expect(patterns).not.toContain('%go%')
  })

  it('matchesRelated needs every word', () => {
    expect(matchesRelated('Senior Kotlin Developer (Android)', ['Kotlin Developer'])).toBe(true)
    expect(matchesRelated('Kotlin Backend Engineer', ['Kotlin Developer'])).toBe(false)
    expect(matchesRelated('Anything', undefined)).toBe(false)
  })
})
