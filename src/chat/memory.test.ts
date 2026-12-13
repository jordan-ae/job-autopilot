import { describe, expect, it } from 'vitest'
import { forgetNote, rememberNote, renderNotes, searchTerms, topicKey } from './memory.js'
import { FileChatStore, MemoryChatStore } from './store.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('memory notes', () => {
  it('turns any topic into a stable key', () => {
    expect(topicKey('Avoid staffing agencies!')).toBe('avoid-staffing-agencies')
    expect(topicKey('  Relocation  plans ')).toBe('relocation-plans')
  })

  it('keeps the injected layer under budget, listing the rest by topic', () => {
    const notes = Array.from({ length: 5 }, (_, i) => ({ topic: `t${i}`, note: 'x'.repeat(50), source: 'agent' as const, updatedAt: '' }))
    const text = renderNotes(notes, 130)
    expect(text.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(2)
    expect(text).toContain('read one with recall: t2, t3, t4')
    expect(renderNotes([])).toBe('(no notes yet)')
  })

  it('searches for the distinctive words only', () => {
    expect(searchTerms('what did I say about Northwind and the visa?')).toEqual(['northwind', 'visa'])
  })

  it('writes one note per topic and forgets by topic', async () => {
    const store = new MemoryChatStore()
    expect(await rememberNote(store, 'No agencies', 'Never staffing agencies.')).toEqual({ ok: true, topic: 'no-agencies' })
    await rememberNote(store, 'no-agencies', 'Never staffing agencies, said twice.')
    expect((await store.notes()).map((note) => note.note)).toEqual(['Never staffing agencies, said twice.'])
    expect((await forgetNote(store, 'No agencies')).ok).toBe(true)
    expect(await store.notes()).toEqual([])
    expect((await forgetNote(store, 'never-there')).ok).toBe(false)
  })
})

describe('chat store', () => {
  it('keeps rows in order even within one millisecond, and keeps their last words in the window', async () => {
    const store = new MemoryChatStore()
    const at = new Date('2026-12-03T10:00:00Z')
    const first = await store.post({ role: 'user', body: 'hello', at })
    const second = await store.post({ role: 'agent', body: 'hi', at })
    expect(second.createdAt > first.createdAt).toBe(true)
    for (let i = 0; i < 40; i++) await store.post({ role: 'agent', body: `update ${i}` })
    const recent = await store.recent({ window: 10, userKeep: 1 })
    expect(recent[0].body).toBe('hello')
    expect(recent).toHaveLength(11)
  })

  it('searches every message, newest first, as excerpts', async () => {
    const store = new MemoryChatStore()
    await store.post({ role: 'user', body: 'Northwind is my dream company, remote only there', at: new Date('2026-11-28T10:00:00Z') })
    await store.post({ role: 'agent', body: 'Noted.', at: new Date('2026-11-28T10:01:00Z') })
    const hits = await store.search('what did I say about Northwind?')
    expect(hits).toEqual([{ at: '2026-11-28T10:00:00.000Z', who: 'user', text: 'Northwind is my dream company, remote only there' }])
    expect(await store.search('Northwind', { before: '2026-11-01T00:00:00Z' })).toEqual([])
  })

  it('persists to its file and reads it back', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'chat-')), 'chat.json')
    const store = new FileChatStore(file)
    await store.post({ role: 'user', body: 'remember me' })
    await store.writeNote('pref', 'Likes mornings.', 'agent')
    const again = new FileChatStore(file)
    expect((await again.recent()).map((row) => row.body)).toEqual(['remember me'])
    expect((await again.notes()).map((note) => note.topic)).toEqual(['pref'])
  })
})
