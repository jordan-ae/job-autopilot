import { callStructured } from '../ai/llm.js'
import { MAX_NOTE_CHARS, normalizeNotes } from './memory.js'
import type { ChatStore } from './store.js'
import type { ChatMessage, DreamOutcome, DreamRun, DreamWrite, MemoryNote, NoteDiff, ProposedNote, TraceEntry } from './types.js'

/**
 * Dreaming: the agent's memory, tidied offline. In a conversation the agent
 * writes notes on the spot, judging what will matter before it knows what
 * comes next, so some notes start wrong, some go stale, some repeat each
 * other. After a conversation, this pass rereads what was actually said and
 * done (the transcript, with the tool calls behind each reply) against the
 * notes, and rewrites the set: corrected, merged, pruned and kept small,
 * because the notes are loaded into every turn and a long injected block is
 * followed less well. Anthropic, "The components of agent memory".
 *
 * Every pass is recorded (the notes before and after, what changed, the
 * model, tokens, latency, how it ended), so whether dreaming helps can be
 * measured, not assumed (dreamEval.ts measures it offline). The write touches
 * only the notes whose text changed, so a note the agent wrote and the dream
 * kept is still the agent's.
 *
 * The CLI runs one pass when a chat session ends. Never throws.
 */

const LOOKBACK_MS = 7 * 24 * 3600_000
export const MAX_DREAM_NOTES = 15
/** Transcript rows one pass reads. A fuller backlog is read over the next passes, oldest first. */
export const DREAM_WINDOW = 200
/** After a failed pass, wait this long before the next try, doubling per failure in a row… */
export const BACKOFF_BASE_MS = 15 * 60_000
/** …up to a day. */
export const BACKOFF_MAX_MS = 24 * 3600_000

export const DREAM_SYSTEM = `You maintain the memory of a job-application agent for one person. The agent reads these notes at the start of every conversation with them, so they must be correct, useful and short.

You get the current notes, the account as it stands, and the conversation since the notes were last tidied (with the tools the agent called and what they returned). Return the full, rewritten set of notes:
- Correct any note the conversation or the account contradicts. The transcript and tool results are the ground truth; a note is only the agent's earlier guess.
- Merge notes that say the same thing; drop notes that are stale, that only repeat what the account already shows (settings, roles, profile facts, application status), or that won't matter again.
- Add what the conversation shows is clearly worth keeping and the agent didn't note: preferences and dislikes, plans and deadlines, context they gave, what worked or went wrong and why.
- At most ${MAX_DREAM_NOTES} notes, each one or two plain sentences under ${MAX_NOTE_CHARS} characters, with a short kebab-case topic. Say how it's known when that matters ("they said on 2 Dec").
- Only what the inputs show. Never invent.
If nothing needs to change, return the notes as they are.`

export const DREAM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['notes'],
  properties: {
    notes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'note'],
        properties: { topic: { type: 'string' }, note: { type: 'string' } },
      },
    },
  },
}

export interface NotePlan extends DreamWrite {
  /** The set as stored after the pass. */
  after: ProposedNote[]
  diff: NoteDiff
  changed: boolean
}

export interface DreamDeps {
  model: string
  rewrite: (args: { system: string; user: string; model: string }) => Promise<{ notes: ProposedNote[]; usage?: { promptTokens: number; completionTokens: number } }>
  store: ChatStore
  /** The account as the agent sees it (prompt.ts renderAccount), and the profile excerpt. */
  account: (now: Date) => Promise<{ text: string; knowledge: string }>
  /** Milliseconds, for latency. */
  clock?: () => number
}

/* ---------------------------------------------------------------- pure parts */

/** The transcript as the dreamer reads it: who said what, when, and the tool calls behind each reply. */
export function renderTranscript(rows: ChatMessage[]): string {
  return rows
    .map((row) => {
      const who = row.role === 'user' ? 'THEM' : 'AGENT'
      const lines = [`[${row.createdAt.slice(0, 16).replace('T', ' ')}] ${who}: ${(row.body || '(no text)').slice(0, 600)}`]
      const trace = Array.isArray(row.payload?.trace) ? (row.payload.trace as TraceEntry[]) : []
      for (const entry of trace) lines.push(`    tool ${entry.name}(${JSON.stringify(entry.args).slice(0, 200)}) → ${entry.result.slice(0, 300)}`)
      return lines.join('\n')
    })
    .join('\n')
}

function renderCurrent(notes: Array<{ topic: string; note: string }>): string {
  return notes.length ? notes.map((note) => `- ${note.topic}: ${note.note}`).join('\n') : '(none yet)'
}

/** Everything the dreamer is given, in one message. */
export function buildDreamInput(input: { notes: Array<{ topic: string; note: string }>; account: string; knowledge: string; rows: ChatMessage[] }): string {
  return [
    `CURRENT NOTES:\n${renderCurrent(input.notes)}`,
    `ACCOUNT NOW:\n${input.account}`,
    input.knowledge ? `PROFILE ON FILE (excerpt):\n${input.knowledge.slice(0, 1500)}` : '',
    `CONVERSATION SINCE THE LAST TIDY:\n${renderTranscript(input.rows)}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * The dream's set against the notes on file: what it keeps, rewrites, adds,
 * drops and renames, and the write that gets there: only the notes whose
 * text changed are written, so the rest keep their author and timestamp.
 */
export function planNotes(before: MemoryNote[], proposed: ProposedNote[], max = MAX_DREAM_NOTES): NotePlan {
  const after = normalizeNotes(proposed, max)
  const onFile = new Map(before.map((note) => [note.topic, note]))
  const next = new Map(after.map((note) => [note.topic, note.note]))
  const diff: NoteDiff = { kept: [], rewritten: [], added: [], dropped: [], renamed: [] }
  for (const { topic, note } of after) {
    const old = onFile.get(topic)
    if (!old) diff.added.push({ topic, note })
    else if (old.note === note) diff.kept.push(topic)
    else diff.rewritten.push({ topic, before: old.note, after: note, source: old.source })
  }
  for (const note of before) if (!next.has(note.topic)) diff.dropped.push({ topic: note.topic, note: note.note, source: note.source })
  // The same words under a new name: a rename, not a loss and a gain.
  for (const gone of [...diff.dropped]) {
    const at = diff.added.findIndex((added) => added.note === gone.note)
    if (at === -1) continue
    diff.renamed.push({ from: gone.topic, to: diff.added[at].topic })
    diff.added.splice(at, 1)
    diff.dropped.splice(diff.dropped.indexOf(gone), 1)
  }
  const upserts = after.filter(({ topic, note }) => onFile.get(topic)?.note !== note)
  const deletes = before.filter((note) => !next.has(note.topic)).map((note) => note.topic)
  return { after, diff, upserts, deletes, changed: upserts.length > 0 || deletes.length > 0 }
}

/**
 * Where the watermark goes after a pass: now, unless the read window was
 * full; then the last row read, so the next pass picks up where this one
 * stopped instead of skipping what didn't fit.
 */
export function nextWatermark(rows: ChatMessage[], limit: number, now: Date): { at: string; full: boolean } {
  const full = rows.length >= limit
  return { at: full ? rows[rows.length - 1].createdAt : now.toISOString(), full }
}

const FAILED: ReadonlySet<DreamOutcome> = new Set(['model_failed', 'write_failed', 'read_failed'])

/**
 * When the next pass may run after failures in a row (runs newest first), or
 * null when the last pass didn't fail. 15 minutes after one failure,
 * doubling, at most a day.
 */
export function retryAt(runs: Array<{ outcome: string; startedAt: string }>): number | null {
  let failures = 0
  for (const run of runs) {
    if (!FAILED.has(run.outcome as DreamOutcome)) break
    failures += 1
  }
  if (failures === 0) return null
  const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1))
  return Date.parse(runs[0].startedAt) + wait
}

/** Spoke since the last pass, and not waiting out a backoff after failed ones. */
export async function dreamDue(store: ChatStore, now = new Date()): Promise<boolean> {
  const last = await store.lastDreamedAt()
  const since = await store.rowsSince(last ?? new Date(now.getTime() - LOOKBACK_MS).toISOString(), DREAM_WINDOW)
  if (!since.some((row) => row.role === 'user')) return false
  const at = retryAt(await store.dreamRuns())
  return at === null || at <= now.getTime()
}

/* ---------------------------------------------------------------- the pass */

/** One pass over one person's notes. Records the pass and returns it. Never throws. */
export async function dream(deps: DreamDeps, now = new Date()): Promise<DreamRun> {
  const clock = deps.clock ?? Date.now
  const started = clock()
  const store = deps.store
  const run: DreamRun = {
    startedAt: now.toISOString(),
    finishedAt: now.toISOString(),
    outcome: 'read_failed',
    model: deps.model,
    rowsRead: 0,
    windowFull: false,
    watermarkFrom: null,
    watermarkTo: null,
    inputChars: null,
    promptTokens: null,
    completionTokens: null,
    latencyMs: null,
    notesBefore: [],
    notesAfter: null,
    diff: null,
    error: null,
  }
  const finish = async (outcome: DreamOutcome, error?: string): Promise<DreamRun> => {
    run.outcome = outcome
    run.error = error ?? null
    run.finishedAt = new Date(now.getTime() + (clock() - started)).toISOString()
    try {
      await store.logDreamRun(run)
    } catch (failure) {
      console.warn(`[chat] dream run not recorded: ${(failure as Error).message}`)
    }
    return run
  }

  try {
    run.watermarkFrom = (await store.lastDreamedAt()) ?? new Date(now.getTime() - LOOKBACK_MS).toISOString()
    const rows = await store.rowsSince(run.watermarkFrom, DREAM_WINDOW)
    run.rowsRead = rows.length
    const mark = rows.length ? nextWatermark(rows, DREAM_WINDOW, now) : { at: now.toISOString(), full: false }
    run.windowFull = mark.full
    run.watermarkTo = mark.at

    if (!rows.some((row) => row.role === 'user')) {
      await store.markDreamed(mark.at)
      return await finish('no_user_turns')
    }

    const [notes, account] = await Promise.all([store.notes(), deps.account(now)])
    run.notesBefore = notes.map(({ topic, note, source }) => ({ topic, note, source }))
    const user = buildDreamInput({ notes, account: account.text, knowledge: account.knowledge, rows })
    run.inputChars = DREAM_SYSTEM.length + user.length

    let proposed: ProposedNote[]
    const asked = clock()
    try {
      const answer = await deps.rewrite({ system: DREAM_SYSTEM, user, model: deps.model })
      proposed = answer.notes ?? []
      run.promptTokens = answer.usage?.promptTokens ?? null
      run.completionTokens = answer.usage?.completionTokens ?? null
    } catch (failure) {
      run.latencyMs = clock() - asked
      return await finish('model_failed', (failure as Error).message.slice(0, 500))
    }
    run.latencyMs = clock() - asked

    // An empty answer for a non-empty memory is far likelier a bad generation
    // than a decision to forget everything; a real "forget" is the agent's tool.
    if (proposed.length === 0 && notes.length > 0) {
      run.notesAfter = []
      await store.markDreamed(mark.at)
      return await finish('kept_on_empty')
    }

    const plan = planNotes(notes, proposed)
    run.notesAfter = plan.after
    run.diff = plan.diff
    if (!plan.changed) {
      await store.markDreamed(mark.at)
      return await finish('unchanged')
    }
    try {
      await store.applyDreamWrite({ upserts: plan.upserts, deletes: plan.deletes })
    } catch (failure) {
      return await finish('write_failed', (failure as Error).message.slice(0, 500))
    }
    await store.markDreamed(mark.at)
    return await finish('written')
  } catch (failure) {
    return await finish('read_failed', (failure as Error).message.slice(0, 500))
  }
}

/** The rewrite through the package's structured-output client (ai/llm.ts). */
export function structuredRewrite(fetchImpl?: typeof fetch): DreamDeps['rewrite'] {
  return async ({ system, user, model }) => {
    const { output, usage } = await callStructured<{ notes: ProposedNote[] }>({
      system,
      user,
      schemaName: 'agent_memory',
      schema: DREAM_SCHEMA,
      maxOutputTokens: 2500,
      model,
      ...(fetchImpl ? { fetchImpl } : {}),
    })
    return { notes: output.notes ?? [], usage }
  }
}
