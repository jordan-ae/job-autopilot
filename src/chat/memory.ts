import type { ChatStore } from './store.js'
import type { MemoryNote } from './types.js'

/**
 * The chat agent's memory, in the layers of Anthropic's "The components of
 * agent memory":
 *
 *   transcripts       the conversation, kept whole and searched by the agent's
 *                     recall tool (ChatStore.search)
 *   memory notes      what the agent judged worth keeping, one note per topic,
 *                     written with remember and forget
 *   injected context  renderNotes(): the notes, capped, loaded into every turn
 *
 * Dreaming (dream.ts) maintains the notes offline.
 */

/** The injected layer stays small: past this the oldest notes are listed by topic only. */
export const INJECT_BUDGET_CHARS = 2500
export const MAX_NOTE_CHARS = 400
export const MAX_NOTES = 40

/** 'Avoid staffing agencies!' → 'avoid-staffing-agencies'. Topics are the notes' keys. */
export function topicKey(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

export type MemoryWrite = { ok: true; topic: string } | { ok: false; message: string }

/** Write (or rewrite) the note on one topic. */
export async function rememberNote(store: ChatStore, rawTopic: string, rawNote: string, source: 'agent' | 'dream' = 'agent'): Promise<MemoryWrite> {
  const topic = topicKey(rawTopic)
  const note = rawNote.trim().replace(/\s+/g, ' ')
  if (!topic) return { ok: false, message: 'The topic needs at least one letter or number.' }
  if (!note) return { ok: false, message: 'The note is empty. To delete a note, use forget.' }
  if (note.length > MAX_NOTE_CHARS) return { ok: false, message: `Keep a note under ${MAX_NOTE_CHARS} characters; this one is ${note.length}. Split it or say it shorter.` }
  try {
    await store.writeNote(topic, note, source)
  } catch (error) {
    return { ok: false, message: `Couldn't save the note: ${(error as Error).message}` }
  }
  return { ok: true, topic }
}

export async function forgetNote(store: ChatStore, rawTopic: string): Promise<MemoryWrite> {
  const topic = topicKey(rawTopic)
  if (!(await store.deleteNote(topic))) return { ok: false, message: `There is no note on "${topic}".` }
  return { ok: true, topic }
}

/**
 * A set of notes as it would be stored: topics keyed, text trimmed and
 * collapsed and capped, one note per topic (the last one given wins), empty
 * ones dropped, at most `max`. Dreaming's plan is made from this, so what it
 * compares is exactly what it would write.
 */
export function normalizeNotes(notes: Array<{ topic: string; note: string }>, max = MAX_NOTES): Array<{ topic: string; note: string }> {
  const clean = new Map<string, string>()
  for (const entry of notes) {
    const topic = topicKey(String(entry.topic ?? ''))
    const note = String(entry.note ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_NOTE_CHARS)
    if (topic && note) clean.set(topic, note)
  }
  return [...clean].slice(0, max).map(([topic, note]) => ({ topic, note }))
}

/**
 * The injected layer: the newest notes in full while they fit the budget,
 * then the rest by topic only (the agent can still read one by topic). A
 * long injected block lowers adherence, so the budget is deliberately small.
 */
export function renderNotes(notes: MemoryNote[], budget = INJECT_BUDGET_CHARS): string {
  if (notes.length === 0) return '(no notes yet)'
  const lines: string[] = []
  const overflow: string[] = []
  let used = 0
  for (const note of notes) {
    const line = `- ${note.topic}: ${note.note}`
    if (used + line.length <= budget) {
      lines.push(line)
      used += line.length
    } else {
      overflow.push(note.topic)
    }
  }
  if (overflow.length) lines.push(`(also on file, by topic; read one with recall: ${overflow.join(', ')})`)
  return lines.join('\n')
}

/** Words worth matching on: drops filler so "what did I say about Northwind" searches for Northwind. */
const STOP = new Set(
  'a an the i me my you your we our it its is was were be been am are to of in on at for from with about and or but not no yes did do does what when where which who why how that this those these there here just so as by say said tell told'.split(' '),
)

export function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'+#.-]*/gu) ?? [])].filter((word) => word.length > 1 && !STOP.has(word)).slice(0, 5)
}

/** ~300 characters around the first matching word. */
export function excerpt(body: string, terms: string[]): string {
  if (body.length <= 300) return body
  const lower = body.toLowerCase()
  const hit = Math.max(0, Math.min(...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0), body.length))
  const start = Math.max(0, hit - 120)
  return `${start > 0 ? '…' : ''}${body.slice(start, start + 300)}${start + 300 < body.length ? '…' : ''}`
}
