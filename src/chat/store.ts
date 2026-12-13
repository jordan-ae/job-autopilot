import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { excerpt, MAX_NOTES, searchTerms } from './memory.js'
import type { ChatMessage, ChatRole, DreamRun, DreamWrite, MemoryNote, TranscriptHit } from './types.js'

/**
 * One person's chat: the conversation, the agent's memory notes, and the
 * dreaming passes over them. Memory for tests, a JSON file for the CLI
 * (`.autopilot/chat-<id>.json`). Like the attempts store, one process at a
 * time: a file is written whole and renamed into place.
 */
export interface ChatStore {
  post(input: { role: ChatRole; body: string; payload?: ChatMessage['payload']; at?: Date }): Promise<ChatMessage>
  /**
   * What a turn reads of the conversation: the latest `window` rows, plus the
   * person's own last `userKeep` messages even when a long stretch of the
   * agent's replies has pushed them out of the window. Oldest first.
   */
  recent(options?: { window?: number; userKeep?: number }): Promise<ChatMessage[]>
  /** Any of the query's words, newest first, as excerpts. Before a time only when `before` is given. */
  search(query: string, options?: { limit?: number; before?: string }): Promise<TranscriptHit[]>
  /** Rows after `after`, oldest first, at most `limit`. */
  rowsSince(after: string, limit: number): Promise<ChatMessage[]>
  /** Newest first, at most MAX_NOTES. */
  notes(): Promise<MemoryNote[]>
  writeNote(topic: string, note: string, source: MemoryNote['source']): Promise<void>
  deleteNote(topic: string): Promise<boolean>
  /** Dreaming's write: the new and changed notes as the dream's, the dropped topics gone, the rest untouched. */
  applyDreamWrite(write: DreamWrite): Promise<void>
  lastDreamedAt(): Promise<string | null>
  markDreamed(at: string): Promise<void>
  logDreamRun(run: DreamRun): Promise<void>
  /** Newest first. */
  dreamRuns(): Promise<DreamRun[]>
}

interface ChatState {
  version: 1
  messages: ChatMessage[]
  notes: MemoryNote[]
  lastDreamedAt: string | null
  dreamRuns: DreamRun[]
}

/** Dream runs kept, newest last. */
const KEEP_DREAM_RUNS = 50

export class MemoryChatStore implements ChatStore {
  protected state: ChatState = { version: 1, messages: [], notes: [], lastDreamedAt: null, dreamRuns: [] }

  /** Called after every change; the file store persists here. */
  protected changed(): void {}

  async post(input: { role: ChatRole; body: string; payload?: ChatMessage['payload']; at?: Date }): Promise<ChatMessage> {
    const last = this.state.messages.at(-1)?.createdAt
    let at = (input.at ?? new Date()).toISOString()
    // Strictly after the last row, so "since" reads never skip one written in the same millisecond.
    if (last && at <= last) at = new Date(Date.parse(last) + 1).toISOString()
    const message: ChatMessage = { id: randomUUID(), role: input.role, body: input.body, payload: structuredClone(input.payload ?? {}), createdAt: at }
    this.state.messages.push(message)
    this.changed()
    return structuredClone(message)
  }

  async recent(options: { window?: number; userKeep?: number } = {}): Promise<ChatMessage[]> {
    const window = options.window ?? 30
    const userKeep = options.userKeep ?? 8
    const all = this.state.messages
    const keep = new Set(all.slice(-window).map((row) => row.id))
    for (const row of all.filter((entry) => entry.role === 'user').slice(-userKeep)) keep.add(row.id)
    return structuredClone(all.filter((row) => keep.has(row.id)))
  }

  async search(query: string, options: { limit?: number; before?: string } = {}): Promise<TranscriptHit[]> {
    const terms = searchTerms(query)
    if (terms.length === 0) return []
    const limit = Math.min(options.limit ?? 12, 30)
    const hits: TranscriptHit[] = []
    for (const row of [...this.state.messages].reverse()) {
      if (!row.body || (options.before && row.createdAt >= options.before)) continue
      const lower = row.body.toLowerCase()
      if (!terms.some((term) => lower.includes(term))) continue
      hits.push({ at: row.createdAt, who: row.role, text: excerpt(row.body, terms) })
      if (hits.length >= limit) break
    }
    return hits
  }

  async rowsSince(after: string, limit: number): Promise<ChatMessage[]> {
    return structuredClone(this.state.messages.filter((row) => row.createdAt > after).slice(0, limit))
  }

  async notes(): Promise<MemoryNote[]> {
    return structuredClone([...this.state.notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_NOTES))
  }

  async writeNote(topic: string, note: string, source: MemoryNote['source']): Promise<void> {
    this.state.notes = this.state.notes.filter((entry) => entry.topic !== topic)
    this.state.notes.push({ topic, note, source, updatedAt: new Date().toISOString() })
    this.changed()
  }

  async deleteNote(topic: string): Promise<boolean> {
    const before = this.state.notes.length
    this.state.notes = this.state.notes.filter((entry) => entry.topic !== topic)
    if (this.state.notes.length === before) return false
    this.changed()
    return true
  }

  async applyDreamWrite(write: DreamWrite): Promise<void> {
    if (write.upserts.length === 0 && write.deletes.length === 0) return
    const now = new Date().toISOString()
    const gone = new Set([...write.deletes, ...write.upserts.map((entry) => entry.topic)])
    this.state.notes = [
      ...this.state.notes.filter((entry) => !gone.has(entry.topic)),
      ...write.upserts.map(({ topic, note }) => ({ topic, note, source: 'dream' as const, updatedAt: now })),
    ]
    this.changed()
  }

  async lastDreamedAt(): Promise<string | null> {
    return this.state.lastDreamedAt
  }

  async markDreamed(at: string): Promise<void> {
    this.state.lastDreamedAt = at
    this.changed()
  }

  async logDreamRun(run: DreamRun): Promise<void> {
    this.state.dreamRuns = [...this.state.dreamRuns, structuredClone(run)].slice(-KEEP_DREAM_RUNS)
    this.changed()
  }

  async dreamRuns(): Promise<DreamRun[]> {
    return structuredClone([...this.state.dreamRuns].reverse())
  }
}

export class FileChatStore extends MemoryChatStore {
  constructor(readonly file: string) {
    super()
    if (!existsSync(file)) return
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<ChatState>
    this.state = {
      version: 1,
      messages: saved.messages ?? [],
      notes: saved.notes ?? [],
      lastDreamedAt: saved.lastDreamedAt ?? null,
      dreamRuns: saved.dreamRuns ?? [],
    }
  }

  protected override changed(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(this.state, null, 2))
    renameSync(temp, this.file)
  }
}
