import type { FormAts, FormField } from 'ats-form-fill'
import { fillAnswers, fillContext } from '../plan/answers.js'
import { questionForField, yoursToAnswer } from '../plan/plan.js'
import type { ApplyContext, ApplyQuestion } from '../types.js'
import type { AgentDeps, AgentAnswer, ClassificationCache } from './agent.js'
import { agentCostUsd, runAgentPass, type AgentRunRecord } from './agentRun.js'

/**
 * The write step for one open form: every question on it that stored data
 * does not answer goes to the agent pass (fields/agent.ts), and what the
 * agent adds comes back as attempt questions for the fill plan.
 *
 * Only the agent's additions are returned as answers. What the resolver
 * already answers is left for the fill plan to resolve again on the page
 * (plan/plan.ts), so each filled value keeps the resolver layer it came from,
 * and the source gate can tell stored data from the agent's drafts.
 *
 * Never put to the agent: files, traps, equal-opportunity questions and
 * consents (plan.ts `yoursToAnswer`), anything already answered on this
 * attempt, and anything already put to the agent on an earlier run of it
 * (`tried`, kept on the attempt as payload.agentTried): each question is given
 * to the agent once per attempt, so a draft the form refuses can't loop. A
 * draft from an earlier run stays a draft: the record that marks it as the
 * agent's is carried over, never replaced.
 *
 * A draft is fitted to its question before it is kept (`fitToQuestion`): a
 * yes/no or choice question takes the draft's leading Yes or No, never a
 * paragraph.
 */
export async function answerForm(
  fields: FormField[],
  input: {
    ctx: ApplyContext
    ats: FormAts
    /** The attempt's questions so far: the applicant's own answers, and earlier drafts. */
    existing: ApplyQuestion[]
    /** The agent pass's record from earlier runs of this attempt. */
    previous?: AgentRunRecord | null
    cache: ClassificationCache
    jobDescription?: string
    /** Question ids already put to the agent on this attempt (payload.agentTried). */
    tried?: string[]
    deps?: Partial<AgentDeps>
  },
): Promise<{ questions: ApplyQuestion[]; record: AgentRunRecord | null; agentAnswers: AgentAnswer[]; costUsd: number; tried: string[] }> {
  const answered = new Set(input.existing.filter((question) => question.answer != null && question.answer !== '').map((question) => question.id))
  const tried = new Set(input.tried ?? [])
  const open = fields
    .filter((field) => !yoursToAnswer(field) && !answered.has(field.key) && !tried.has(field.key))
    .map((field): ApplyQuestion => ({ ...questionForField(field, ''), answer: null }))
  if (open.length === 0) return { questions: input.existing, record: input.previous ?? null, agentAnswers: [], costUsd: 0, tried: [...tried] }

  const stored = fillAnswers(open, input.ctx.profile, input.ctx.job.company, fillContext(input.ctx))
  const { questions: after, record, agentAnswers } = await runAgentPass(stored, input.ctx, input.ats, {
    cache: input.cache,
    jobDescription: input.jobDescription,
    deps: input.deps,
  })

  const added: ApplyQuestion[] = []
  const has = (value: ApplyQuestion['answer']) => value != null && value !== '' && !(Array.isArray(value) && value.length === 0)
  after.forEach((question, index) => {
    const before = stored[index]
    if (has(before?.answer) || !has(question.answer)) return
    const answer = fitToQuestion(question, question.answer)
    if (has(answer)) added.push({ ...question, answer })
  })
  // What is kept as the agent's answer is what goes into the form: a draft
  // that did not fit its question is dropped, a fitted one kept as fitted.
  const fitted = new Map(added.map((question) => [question.id, question.answer]))
  const asFitted = <T extends { questionId: string; answer: AgentAnswer['answer'] }>(answers: T[]): T[] =>
    answers.filter((answer) => fitted.has(answer.questionId)).map((answer) => ({ ...answer, answer: fitted.get(answer.questionId) as T['answer'] }))
  const thisRun = record ? { ...record, answers: asFitted(record.answers) } : null
  const keep = input.existing.filter((question) => !added.some((entry) => entry.id === question.id))
  return {
    questions: [...keep, ...added],
    record: mergeRecords(input.previous ?? null, thisRun),
    agentAnswers: asFitted(agentAnswers),
    costUsd: agentCostUsd(record),
    tried: [...tried, ...open.map((question) => question.id)],
  }
}

const YES_NO_QUESTION = /^\s*(are|do|does|did|have|has|had|will|would|can|could|is|were|was)\s+you\b/i

/**
 * A written answer is not a choice: a yes/no question ("Are you experienced
 * with design systems?") takes "Yes" or "No", not a paragraph (12-03: a draft
 * sent into a Yes/No dropdown was refused and the form handed back). A
 * paragraph that does not open with yes or no cannot answer it: null, and the
 * question is asked. Open-ended questions keep the draft as written.
 */
export function fitToQuestion(question: Pick<ApplyQuestion, 'label' | 'type' | 'options'>, answer: ApplyQuestion['answer']): ApplyQuestion['answer'] {
  if (typeof answer !== 'string' || question.type === 'textarea') return answer
  // One of the form's own options, however long ("Yes, I am authorized to work in the United States").
  if (question.options?.some((option) => option.trim().toLowerCase() === answer.trim().toLowerCase())) return answer
  const choice = question.type === 'select' || question.type === 'boolean' || (question.options?.length ?? 0) > 0 || YES_NO_QUESTION.test(question.label)
  if (!choice || answer.length <= 40) return answer
  const lead = answer.match(/^\s*(yes|no)\b/i)?.[1]
  return lead ? (lead.toLowerCase() === 'yes' ? 'Yes' : 'No') : null
}

/** Earlier runs' record with this run's added: every draft ever made on the attempt stays listed. */
export function mergeRecords(previous: AgentRunRecord | null, next: AgentRunRecord | null): AgentRunRecord | null {
  if (!previous) return next
  if (!next) return previous
  const ids = new Set(next.answers.map((answer) => answer.questionId))
  return {
    usage: {
      calls: previous.usage.calls + next.usage.calls,
      inputTokens: previous.usage.inputTokens + next.usage.inputTokens,
      outputTokens: previous.usage.outputTokens + next.usage.outputTokens,
      costUsd: Number((previous.usage.costUsd + next.usage.costUsd).toFixed(6)),
      latencyMs: previous.usage.latencyMs + next.usage.latencyMs,
      model: next.usage.model || previous.usage.model,
    },
    draftCostUsd: Number((previous.draftCostUsd + next.draftCostUsd).toFixed(6)),
    mappings: [...previous.mappings.filter((mapping) => !next.mappings.some((entry) => entry.questionId === mapping.questionId)), ...next.mappings],
    notes: [...previous.notes, ...next.notes].slice(-20),
    answers: [...previous.answers.filter((answer) => !ids.has(answer.questionId)), ...next.answers],
  }
}
