import type { Store } from '../store/types.js'
import type { PoolJob } from '../selection/candidates.js'
import type { selectJobs } from '../selection/select.js'
import type { WordsModel } from './answers.js'
import { claimsInFlight, replyProblem } from './checks.js'
import { chatState, type SessionMode } from './context.js'
import { noDashes } from './dashes.js'
import type { ChatCompletionMessage, CompleteArgs, ModelStep } from './models.js'
import type { Person } from './person.js'
import { historyMessages, historyText, systemPrompt, VOICE_EXAMPLE } from './prompt.js'
import type { RunApplication } from './runner.js'
import { applicationIdsOf, applicationsNow, applicationsOf, MOVING } from './status.js'
import type { ChatStore } from './store.js'
import { toolSpecs, type ChatTool, type ToolContext, type ToolOutcome } from './toolkit.js'
import { startsASend } from './toolNames.js'
import type { ChatMessage, TraceEntry } from './types.js'

/**
 * One turn of the chat, as an agent: a model with tools, in a loop, reading
 * the result of every step before choosing the next: the shape Anthropic's
 * "Building effective agents" describes ("LLMs using tools based on
 * environmental feedback in a loop"), on the plain chat-completions format
 * with no framework in between.
 *
 *   context   system prompt + ACCOUNT snapshot + MEMORY notes (prompt.ts),
 *             the recent conversation with its replayed tool calls, and the
 *             person's message
 *   loop      the model reads, calls tools (toolkit.ts), sees their results,
 *             and calls more or answers: at most `maxSteps` tool rounds, then
 *             it must answer. Tools run one at a time: there is one browser
 *             and one terminal to confirm a submit in.
 *   checks    the answer passes checks.ts or goes back with the reason; a
 *             model that errors, or keeps failing, hands over to the fallback
 *   record    the reply is kept with the turn's tool calls (payload.trace),
 *             which later turns replay and dreaming reads
 */

/** Everything a turn acts on. */
export interface ChatWorld {
  store: Store
  chat: ChatStore
  person: Person
  jobs: PoolJob[]
  mode: SessionMode
  run: RunApplication
  words: WordsModel | null
  notify?: (line: string) => void
  select?: typeof selectJobs
}

export interface HarnessDeps {
  complete: (args: CompleteArgs) => Promise<ModelStep>
  now: () => Date
  tools: ChatTool[]
  model: string
  fallbackModel: string
  /** Tool rounds in one turn before the model must answer. */
  maxSteps: number
  /**
   * Which reply checks run: 'all' (the default), or 'core': only what can be
   * checked against facts (empty, language, links and numbers no source has),
   * without the prose rules or the history corrections. The eval measures a
   * model with 'core' to see how much of the rule pile it still needs.
   */
  checks?: 'all' | 'core'
}

/** What the terminal shows while a turn runs. A throwing hook is the hook's problem, not the turn's. */
export interface TurnHooks {
  /** A tool call started, finished or failed. */
  onStep?: (step: { id: string; label: string; state: 'running' | 'done' | 'failed' }) => void
  /** More of the model's reasoning, as it streams. */
  onThinking?: (delta: string) => void
  /** A draft went back to the model, and why. */
  onRewrite?: (problem: string) => void
}

export type TurnResult =
  | { ok: true; reply: ChatMessage; trace: TraceEntry[]; model: string; rewrites: number }
  | { ok: false; error: string; trace: TraceEntry[] }

/** Rewrites a reply may get after failing a check, before the turn gives up. */
const MAX_REWRITES = 3

/** What a tool result may carry into the context, and into the stored trace. */
const RESULT_CHARS = 6000
// Enough for a whole find_jobs list: at 600 a later turn saw two of eight
// matches, and "try another one" re-offered one that had just failed.
const TRACE_RESULT_CHARS = 3000

/** A reply whose own turn really sent something: its in-flight words were true then. */
function sentInTurn(row: ChatMessage): boolean {
  return (row.payload?.trace ?? []).some((entry) => entry.ok && startsASend(entry.name, entry.args))
}

/** Appended to each such message in the history. */
export const WRONG_NOTE = '[note from the app: this message was wrong: no run was started for it, nothing was queued or being sent, and it was not sent]'

/** Added to the system prompt when the history holds in-flight claims that aren't true. */
export const CORRECTION =
  "CORRECTION\nSome of your earlier messages in this chat said an application was queued, first in line, in a run, or being sent. None of that was true. Nothing runs in the background here: an application is filled or sent only while apply runs it inside a turn, and nothing is with the browser now (ACCOUNT). Nothing went out unless ACCOUNT or a tool says it was sent. If it comes up, or they ask about \"the run\", say plainly that you were wrong and give the real status. A question about it is not a request to send: ask whether they want it sent, and send only when they say so."

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export async function runChatTurn(text: string, world: ChatWorld, deps: HarnessDeps, hooks: TurnHooks = {}): Promise<TurnResult> {
  const notify = <K extends keyof TurnHooks>(name: K, ...args: Parameters<NonNullable<TurnHooks[K]>>) => {
    try {
      ;(hooks[name] as ((...a: unknown[]) => void) | undefined)?.(...args)
    } catch {
      // Presentation only.
    }
  }
  const now = deps.now()
  const userId = world.person.applicant.userId
  const rows = await world.chat.recent()
  // Every application the history mentions, read now: the history shows
  // each with this status, never what an old message said (status.ts).
  const [state, notes, current] = await Promise.all([
    chatState({ store: world.store, person: world.person, mode: world.mode, jobs: world.jobs, now }),
    world.chat.notes(),
    applicationsNow(world.store, userId, rows.flatMap(applicationIdsOf)),
  ])
  await world.chat.post({ role: 'user', body: text, at: now })

  const nothingInFlight = !state.applications.some((app) => app.standing && MOVING.has(app.standing))
  // Earlier messages that said an application was queued or being sent, when
  // nothing is with the browser, were wrong, and the model believes its own
  // history over ACCOUNT. Say so before it repeats them, in the system
  // prompt and on the wrong message itself, where the model reads it.
  const wrong = (row: ChatMessage) => nothingInFlight && row.role === 'agent' && !sentInTurn(row) && claimsInFlight(row.body)
  const core = deps.checks === 'core'
  const misled = !core && rows.some(wrong)
  const system = systemPrompt(state, notes, now) + (misled ? `\n\n${CORRECTION}` : '')
  const history = historyMessages(
    rows.map((row) => (misled && wrong(row) ? { ...row, body: `${row.body}\n${WRONG_NOTE}` } : row)),
    current,
  )
  const messages: ChatCompletionMessage[] = [{ role: 'system', content: system }, ...history, { role: 'user', content: text }]
  // The voice example's made-up facts never license a real reply.
  const sources: string[] = [system.replace(VOICE_EXAMPLE, ''), historyText(history), text]
  const ctx: ToolContext = { ...world, now, state, message: text }
  const byName = new Map(deps.tools.map((tool) => [tool.name, tool]))
  const specs = toolSpecs(deps.tools)

  const trace: TraceEntry[] = []
  let wrote = false
  let model = deps.model
  let fellBack = false
  let toolRounds = 0
  let rewrites = 0
  let reply: string | null = null
  let lastError = ''

  for (;;) {
    const mustAnswer = toolRounds >= deps.maxSteps
    let step: ModelStep
    try {
      step = await deps.complete({ model, messages, tools: specs, toolChoice: mustAnswer ? 'none' : 'auto', onReasoning: (delta) => notify('onThinking', delta) })
    } catch (error) {
      lastError = (error as Error).message
      if (fellBack || model === deps.fallbackModel) break
      model = deps.fallbackModel
      fellBack = true
      continue
    }

    if (step.toolCalls.length > 0 && !mustAnswer) {
      toolRounds += 1
      messages.push({
        role: 'assistant',
        content: step.content || null,
        tool_calls: step.toolCalls.map((call) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: call.arguments } })),
      })
      for (const call of step.toolCalls) {
        const args = parseArgs(call.arguments)
        const tool = byName.get(call.name)
        let outcome: ToolOutcome
        if (!tool) outcome = { ok: false, result: { ok: false, error: `There is no tool called ${call.name}.` } }
        else if (!args) outcome = { ok: false, result: { ok: false, error: 'The arguments were not valid JSON. Call it again with a JSON object.' } }
        else {
          const label = tool.label(args)
          notify('onStep', { id: call.id, label, state: 'running' })
          try {
            outcome = await tool.run(args, ctx)
          } catch (error) {
            outcome = { ok: false, result: { ok: false, error: `The tool failed (${(error as Error).message}). Tell them it didn't work, or try another way.` } }
          }
          notify('onStep', { id: call.id, label, state: outcome.ok ? 'done' : 'failed' })
        }
        if (outcome.ok && tool?.write) wrote = true
        const content = JSON.stringify(outcome.result).slice(0, RESULT_CHARS)
        messages.push({ role: 'tool', tool_call_id: call.id, content })
        sources.push(content)
        trace.push({ id: call.id, name: call.name, args: args ?? {}, result: content.slice(0, TRACE_RESULT_CHARS), ok: outcome.ok })
      }
      continue
    }

    const draft = noDashes(step.content.trim())
    const problem = replyProblem({ reply: draft, message: text, sources: sources.join('\n'), wroteSomething: wrote, nothingInFlight, cardBelow: false, coreOnly: core })
    if (!problem) {
      reply = draft
      break
    }
    notify('onRewrite', problem)
    rewrites += 1
    if (rewrites > MAX_REWRITES) {
      lastError = `every draft failed a check (last: ${problem})`
      break
    }
    // A model that keeps breaking the same rule gets replaced for the rest of the turn.
    if (rewrites === 2 && !fellBack && model !== deps.fallbackModel) {
      model = deps.fallbackModel
      fellBack = true
    }
    messages.push({ role: 'assistant', content: draft })
    messages.push({ role: 'user', content: `(Note from the app, not from them: that reply was not sent because ${problem}. Write the reply again.)` })
  }

  if (!reply) return { ok: false, error: lastError || 'the model gave no reply', trace }
  const applications = applicationsOf(trace)
  const payload: ChatMessage['payload'] = {}
  if (trace.length) payload.trace = trace
  // Applications this turn started or sent: later turns see where each stands now.
  if (applications.length) payload.applications = applications
  const row = await world.chat.post({ role: 'agent', body: reply, payload, at: deps.now() })
  return { ok: true, reply: row, trace, model, rewrites }
}
