import { boardName, classifyApplyTarget, formLinksIn, isWalled, wallCode, wallSentence, type ApplyTarget } from './target.js'

/**
 * Where the agent runner starts for a posting, decided without a browser.
 *
 * The posting's apply link, unless its description links to exactly one
 * fill-engine form (an HN thread naming its Ashby posting, a board's copy
 * quoting the Greenhouse link): then that form, which the normal executor run
 * carries. Exactly one, because a description that links several is a
 * company's whole board, and the wrong one would be an application to the
 * wrong job.
 *
 * A job board's listing page is no start: applications are made only on the
 * employer's own site, and a board's copy that does not lead there is handed
 * back (`job_board`).
 */
export type AgentStart =
  | { kind: 'go'; url: string; target: Exclude<ApplyTarget, { kind: 'account' | 'login' | 'invalid' }> }
  | { kind: 'walled'; url: string; code: 'account_required' | 'login_required' | 'unsupported' | 'job_board'; reason: string }

export function agentStartFrom(applyUrl: string, description: string): AgentStart {
  const links = formLinksIn(description)
  if (links.length === 1) {
    const target = classifyApplyTarget(links[0])
    if (target.kind === 'fill') return { kind: 'go', url: links[0], target }
  }
  const target = classifyApplyTarget(applyUrl)
  if (isWalled(target)) return { kind: 'walled', url: applyUrl, code: wallCode(target), reason: wallSentence(target) }
  if (target.kind === 'listing') {
    return {
      kind: 'walled',
      url: applyUrl,
      code: 'job_board',
      reason: `This job is listed on ${boardName(target.site)}, a job board. Autopilot applies only on the employer's own site, and this listing doesn't lead to it.`,
    }
  }
  return { kind: 'go', url: applyUrl, target }
}
