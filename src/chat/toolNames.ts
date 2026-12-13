/**
 * The chat agent's tool names, and what a call does. One tool per job to be
 * done; when one tool does two related things, what the call does is read
 * from its arguments, never from a second near-twin tool the model could
 * pick wrong.
 *
 *   routesOf     what a call does, from its arguments ("find_jobs.matches"
 *                or "find_jobs.lookup"). The toolkit dispatches on it, the
 *                eval judges by it, and the send checks read it.
 *
 * Pure: no imports, so the prompt and the eval can use it without loading
 * the toolkit.
 */

export interface ToolCall {
  name: string
  args: Record<string, unknown>
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
/** Given: not missing, not blank, not an empty list. */
const given = (value: unknown): boolean =>
  value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '') && !(Array.isArray(value) && value.length === 0)

/** update_search's fields that are settings, and those that are the profile's targeting. */
export const SETTINGS_FIELDS = [
  'daily_target',
  'remote_only',
  'add_locations',
  'remove_locations',
  'add_avoided_companies',
  'remove_avoided_companies',
  'add_avoided_keywords',
  'remove_avoided_keywords',
] as const
export const TARGETING_FIELDS = ['add_target_roles', 'remove_target_roles', 'seniority', 'work_style', 'salary_floor', 'add_must_have_skills', 'remove_must_have_skills'] as const

/** What a call does, by its arguments: one route, or two when it does two things (facts and a note). */
export function routesOf(name: string, rawArgs: Record<string, unknown> | null | undefined): string[] {
  const args = rawArgs ?? {}
  switch (name) {
    case 'applications':
      return [given(args.application_id) ? 'applications.get' : 'applications.list']
    case 'find_jobs':
      return [given(args.company) || given(args.title) ? 'find_jobs.lookup' : 'find_jobs.matches']
    case 'apply': {
      const action = text(args.action) || 'send'
      if (given(args.application_id)) return [`apply.${action}`]
      // A job they picked from find_jobs, or a posting's link they pasted.
      return [action === 'send' && (given(args.job_id) || given(args.url)) ? 'apply.job' : 'apply.unclear']
    }
    case 'answer_questions':
      return [given(args.reply) ? 'answer_questions.words' : 'answer_questions.by_id']
    case 'update_search': {
      const routes: string[] = []
      if (SETTINGS_FIELDS.some((field) => given(args[field]))) routes.push('update_search.settings')
      // "Remote only" is a targeting change too: work style remote.
      if (TARGETING_FIELDS.some((field) => given(args[field])) || args.remote_only === true) routes.push('update_search.targeting')
      return routes.length ? routes : ['update_search.nothing']
    }
    case 'remember': {
      const routes: string[] = []
      if (given(args.facts) || given(args.work_authorization)) routes.push('remember.facts')
      if (given(args.note)) routes.push('remember.note')
      return routes.length ? routes : ['remember.nothing']
    }
    case 'recall': {
      const routes: string[] = []
      if (given(args.topic)) routes.push('recall.note')
      if (given(args.query)) routes.push('recall.search')
      return routes.length ? routes : ['recall.nothing']
    }
    default:
      return [name]
  }
}

/** The call hands an application to the browser to send: a job they picked, or one waiting for their go. */
export function startsASend(name: string, args: Record<string, unknown> | null | undefined): boolean {
  return routesOf(name, args).some((route) => route === 'apply.job' || route === 'apply.send')
}
