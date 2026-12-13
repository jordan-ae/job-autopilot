/**
 * The chat's records. One person's conversation, their memory notes and the
 * dreaming passes over them live in one ChatStore (store.ts).
 */

export type ChatRole = 'user' | 'agent'

export interface ChatMessage {
  id: string
  role: ChatRole
  body: string
  /** An agent reply keeps the tool calls behind it here, as `trace`. */
  payload: { trace?: TraceEntry[]; [key: string]: unknown }
  createdAt: string
}

/** One tool call of a reply, kept with it so the next turns and the dreamer can see what was done. */
export interface TraceEntry {
  /** The model's call id. */
  id: string
  name: string
  args: Record<string, unknown>
  /** What the tool returned, clipped. */
  result: string
  ok: boolean
}

export interface MemoryNote {
  topic: string
  note: string
  source: 'agent' | 'dream'
  updatedAt: string
}

/** What a dream writes: new or changed notes, and the topics it dropped. */
export interface DreamWrite {
  upserts: Array<{ topic: string; note: string }>
  deletes: string[]
}

export interface TranscriptHit {
  at: string
  who: 'user' | 'agent'
  text: string
}

export interface ProposedNote {
  topic: string
  note: string
}

export type DreamOutcome = 'written' | 'unchanged' | 'kept_on_empty' | 'no_user_turns' | 'model_failed' | 'write_failed' | 'read_failed'

/** What changed between the notes on file and the dream's set. */
export interface NoteDiff {
  /** Same topic, same text. */
  kept: string[]
  /** Same topic, new text. */
  rewritten: Array<{ topic: string; before: string; after: string; source: MemoryNote['source'] }>
  /** A topic that wasn't on file. */
  added: ProposedNote[]
  /** A topic on file the dream left out. */
  dropped: Array<{ topic: string; note: string; source: MemoryNote['source'] }>
  /** Same text under a new topic. */
  renamed: Array<{ from: string; to: string }>
}

/** One dreaming pass, as the store keeps it: so whether dreaming helps can be measured, not assumed. */
export interface DreamRun {
  startedAt: string
  finishedAt: string
  outcome: DreamOutcome
  model: string
  rowsRead: number
  windowFull: boolean
  watermarkFrom: string | null
  watermarkTo: string | null
  inputChars: number | null
  promptTokens: number | null
  completionTokens: number | null
  latencyMs: number | null
  notesBefore: Array<{ topic: string; note: string; source: MemoryNote['source'] }>
  notesAfter: ProposedNote[] | null
  diff: NoteDiff | null
  error: string | null
}
