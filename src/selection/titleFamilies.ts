import { callStructured, llmConfigured } from '../ai/llm.js'
import type { TargetProfile } from './candidates.js'
import { tokenize } from './score.js'

/**
 * What a target title means, not how it is spelled. "Mobile, Fullstack, iOS,
 * Frontend, Backend" is a search for mobile developers, full-stack engineers,
 * software engineers and the like: a posting titled "Kotlin Developer" or
 * "Senior Software Engineer" is one of those even though it shares no word
 * with the list. In Arkoo (2026-12-02), word-for-word matching left 267 of
 * 8,908 postings and dropped every remote "Software Engineer" role the
 * applicant wanted.
 *
 * Two layers: a fixed family map (free, instant, always there) and, when a
 * model is configured, the model naming related titles for whatever the map
 * doesn't know. The applicant's saved targets are never changed; this widens
 * the search only. Whether a posting really fits stays the match score's
 * call (match.ts: Jev reads the posting against the targets).
 */

/** Title words → the titles postings use for that kind of job. */
const FAMILIES: Array<{ when: RegExp; titles: string[] }> = [
  {
    when: /\b(mobile|ios|android|swift|swiftui|kotlin|flutter|react native|dart|objective-c|xamarin)\b/,
    titles: [
      'Mobile Developer',
      'Mobile Engineer',
      'Mobile Software Engineer',
      'iOS Developer',
      'iOS Engineer',
      'Android Developer',
      'Android Engineer',
      'Swift Developer',
      'Kotlin Developer',
      'Flutter Developer',
      'React Native Developer',
      'React Native Engineer',
    ],
  },
  {
    when: /\b(fullstack|full stack|full-stack)\b/,
    titles: ['Fullstack Developer', 'Fullstack Engineer', 'Software Engineer', 'Software Developer', 'Web Developer', 'Product Engineer', 'Application Developer', 'JavaScript Developer', 'TypeScript Developer'],
  },
  {
    when: /\b(frontend|front end|front-end|react|vue|angular|ui engineer|web developer)\b/,
    titles: ['Frontend Developer', 'Frontend Engineer', 'React Developer', 'React Engineer', 'Vue Developer', 'Angular Developer', 'UI Engineer', 'Web Developer', 'JavaScript Developer', 'TypeScript Developer', 'Software Engineer'],
  },
  {
    when: /\b(backend|back end|back-end|api|node|nodejs|golang|go developer|java|python|ruby|rails|php|laravel|django|\.net|platform engineer)\b/,
    titles: [
      'Backend Developer',
      'Backend Engineer',
      'Software Engineer',
      'Software Developer',
      'Node.js Developer',
      'Node Engineer',
      'Golang Developer',
      'Golang Engineer',
      'Python Developer',
      'Python Engineer',
      'Java Developer',
      'Ruby on Rails Developer',
      'Rails Engineer',
      'PHP Developer',
      'API Engineer',
      'Platform Engineer',
    ],
  },
  {
    when: /\b(software engineer|software developer|developer|programmer)\b/,
    titles: ['Software Engineer', 'Software Developer', 'Product Engineer', 'Application Developer'],
  },
  {
    when: /\b(devops|sre|site reliability|infrastructure|cloud)\b/,
    titles: ['DevOps Engineer', 'Site Reliability Engineer', 'Infrastructure Engineer', 'Cloud Engineer', 'Platform Engineer'],
  },
  {
    when: /\b(data engineer|data engineering|etl|analytics engineer)\b/,
    titles: ['Data Engineer', 'Analytics Engineer', 'ETL Developer', 'Data Platform Engineer'],
  },
  {
    when: /\b(ai|ml|machine learning|llm|genai)\b/,
    titles: ['AI Engineer', 'Machine Learning Engineer', 'ML Engineer', 'Applied AI Engineer', 'LLM Engineer'],
  },
]

/** The fixed families a set of target titles belongs to. */
export function familyTitles(targets: string[]): string[] {
  const out: string[] = []
  for (const target of targets) {
    const text = ` ${target.toLowerCase().replace(/[^a-z0-9.+#-]+/g, ' ')} `
    for (const family of FAMILIES) if (family.when.test(text)) out.push(...family.titles)
  }
  return out
}

export interface TitleExpandDeps {
  /** Related job titles for the targets, from a model. Throws when it can't. */
  related: (targets: string[]) => Promise<string[]>
}

const SYSTEM = `A job seeker lists the kinds of roles they want. List the job titles employers actually post for those same kinds of roles, so a search finds them all: plain synonyms ("Full Stack Engineer" for "Fullstack"), stack-specific variants ("Kotlin Developer", "Swift Engineer" for mobile; "Golang Developer", "Rails Engineer" for backend), and the general title when it covers the role ("Software Engineer"). Only titles for the same kinds of work, nothing adjacent (no QA, design, product management, data science or management unless they asked for it). No seniority words. At most 25 titles.`

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['titles'],
  properties: { titles: { type: 'array', items: { type: 'string' } } },
}

/** The configured LLM (ai/llm.ts); with none configured it throws, and the fixed families stand alone. */
export const defaultTitleExpandDeps: TitleExpandDeps = {
  related: async (targets) => {
    if (!llmConfigured()) throw new Error('no model configured')
    const { output } = await callStructured<{ titles: string[] }>({
      system: SYSTEM,
      user: `ROLES THEY WANT:\n${targets.join('\n')}`,
      schemaName: 'related_titles',
      schema: SCHEMA,
      maxOutputTokens: 500,
      timeoutMs: 30_000,
    })
    return output.titles
  },
}

const DAY_MS = 24 * 60 * 60_000
const cache = new Map<string, { at: number; titles: string[] }>()

/** Keep only what reads like a job title: short, words, no seniority. */
function cleanTitle(title: string): string | null {
  const text = title.replace(/\s+/g, ' ').trim()
  if (text.length < 2 || text.length > 48 || !/[a-z]/i.test(text)) return null
  const stripped = text
    .replace(/\b(senior|sr\.?|junior|jr\.?|lead|staff|principal|mid[- ]level|intern)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return tokenize(stripped).length > 0 ? stripped : null
}

/** The model's related titles for these targets, cached a day; [] when it can't answer. */
async function modelTitles(targets: string[], deps: TitleExpandDeps, now: number): Promise<string[]> {
  const key = targets
    .map((target) => target.toLowerCase().trim())
    .sort()
    .join('|')
  const held = cache.get(key)
  if (held && now - held.at < DAY_MS) return held.titles
  try {
    const titles = (await deps.related(targets)).slice(0, 25)
    cache.set(key, { at: now, titles })
    return titles
  } catch {
    // The fixed families are enough to search by.
    return []
  }
}

/** Every title the search should treat as one of the applicant's: theirs first, then the families, then the model's. */
export async function expandTargetTitles(targets: string[], deps: TitleExpandDeps = defaultTitleExpandDeps, now = Date.now()): Promise<string[]> {
  if (targets.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  const add = (title: string) => {
    const clean = cleanTitle(title)
    if (!clean) return
    const key = tokenize(clean).join(' ')
    if (seen.has(key)) return
    seen.add(key)
    out.push(clean)
  }
  for (const target of targets) add(target)
  for (const title of familyTitles(targets)) add(title)
  for (const title of await modelTitles(targets, deps, now)) add(title)
  return out.slice(0, 80)
}

/**
 * The profiles as the search sees them: the same profiles, each carrying the
 * related titles of its targets. Kept apart from targetTitles on purpose: a
 * related title only counts when ALL its words are in the posting's title
 * (candidates.ts relevance), so "Product Engineer" does not let "Product
 * Manager" in the way half of a two-word title would.
 */
export async function withTitleFamilies(profiles: TargetProfile[], deps: TitleExpandDeps = defaultTitleExpandDeps): Promise<TargetProfile[]> {
  return Promise.all(
    profiles.map(async (profile) => {
      const own = profile.targeting.targetTitles
      if (own.length === 0) return profile
      const ownKeys = new Set(own.map((title) => tokenize(title).join(' ')))
      const relatedTitles = (await expandTargetTitles(own, deps)).filter((title) => !ownKeys.has(tokenize(title).join(' ')))
      return { ...profile, relatedTitles }
    }),
  )
}

/** Tests only. */
export function resetTitleCache(): void {
  cache.clear()
}
