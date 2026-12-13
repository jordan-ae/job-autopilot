import { describe, expect, it } from 'vitest'
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, DREAM_WINDOW, dream, dreamDue, nextWatermark, planNotes, retryAt, type DreamDeps } from './dream.js'
import { MemoryChatStore } from './store.js'
import type { ChatMessage, MemoryNote } from './types.js'

const note = (topic: string, text: string, source: MemoryNote['source'] = 'agent'): MemoryNote => ({ topic, note: text, source, updatedAt: '2026-12-01T10:00:00Z' })
const row = (role: 'user' | 'agent', body: string, at: string): ChatMessage => ({ id: at, role, body, payload: {}, createdAt: at })

describe('planNotes', () => {
  it('sorts the dream set into kept, rewritten, added, dropped and renamed, and writes only the changes', () => {
    const before = [note('no-agencies', 'Never staffing agencies.'), note('salary', 'Floor is 90k.'), note('stale', 'Was looking at Globex.'), note('berlin', 'Moving to Berlin in March 2027.')]
    const plan = planNotes(before, [
      { topic: 'no-agencies', note: 'Never staffing agencies.' },
      { topic: 'Salary', note: '  Floor is   70k now. ' },
      { topic: 'relocation', note: 'Moving to Berlin in March 2027.' },
      { topic: 'take-home', note: 'Refuses take-homes over 4 hours.' },
    ])
    expect(plan.diff.kept).toEqual(['no-agencies'])
    expect(plan.diff.rewritten).toEqual([{ topic: 'salary', before: 'Floor is 90k.', after: 'Floor is 70k now.', source: 'agent' }])
    expect(plan.diff.added).toEqual([{ topic: 'take-home', note: 'Refuses take-homes over 4 hours.' }])
    expect(plan.diff.dropped).toEqual([{ topic: 'stale', note: 'Was looking at Globex.', source: 'agent' }])
    expect(plan.diff.renamed).toEqual([{ from: 'berlin', to: 'relocation' }])
    expect(plan.upserts.map((entry) => entry.topic)).toEqual(['salary', 'relocation', 'take-home'])
    expect(plan.deletes).toEqual(['stale', 'berlin'])
    expect(plan.changed).toBe(true)
  })

  it('sees an identical set as no change', () => {
    const plan = planNotes([note('a', 'One.'), note('b', 'Two.', 'dream')], [{ topic: 'b', note: 'Two.' }, { topic: 'a', note: 'One.' }])
    expect(plan.changed).toBe(false)
    expect(plan.upserts).toEqual([])
    expect(plan.deletes).toEqual([])
  })

  it('caps the set and keeps one note per topic', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ topic: `t${i}`, note: `Note ${i}.` }))
    expect(planNotes([], many).after).toHaveLength(15)
    expect(planNotes([], [{ topic: 'x', note: 'first' }, { topic: 'X', note: 'second' }]).after).toEqual([{ topic: 'x', note: 'second' }])
  })
})

describe('nextWatermark and retryAt', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  it('moves to now when everything was read, or stops at the last row read when the window was full', () => {
    expect(nextWatermark([row('user', 'hi', '2026-12-03T10:00:00Z')], DREAM_WINDOW, now)).toEqual({ at: now.toISOString(), full: false })
    const rows = Array.from({ length: 3 }, (_, i) => row('user', 'x', `2026-12-03T10:0${i}:00Z`))
    expect(nextWatermark(rows, 3, now)).toEqual({ at: '2026-12-03T10:02:00Z', full: true })
  })

  it('waits only after failed passes, doubling up to a day', () => {
    const at = '2026-12-03T12:00:00Z'
    const t = Date.parse(at)
    expect(retryAt([])).toBeNull()
    expect(retryAt([{ outcome: 'written', startedAt: at }, { outcome: 'model_failed', startedAt: at }])).toBeNull()
    expect(retryAt([{ outcome: 'model_failed', startedAt: at }])).toBe(t + BACKOFF_BASE_MS)
    expect(retryAt([{ outcome: 'write_failed', startedAt: at }, { outcome: 'model_failed', startedAt: at }, { outcome: 'unchanged', startedAt: at }])).toBe(t + 2 * BACKOFF_BASE_MS)
    expect(retryAt(Array.from({ length: 12 }, () => ({ outcome: 'model_failed', startedAt: at })))).toBe(t + BACKOFF_MAX_MS)
  })
})

describe('dream', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  const deps = (store: MemoryChatStore, rewrite: DreamDeps['rewrite']): DreamDeps => ({ model: 'test', rewrite, store, account: async () => ({ text: 'ACCOUNT', knowledge: 'CV' }) })

  async function talked(): Promise<MemoryChatStore> {
    const store = new MemoryChatStore()
    await store.post({ role: 'user', body: 'never staffing agencies please', at: new Date('2026-12-03T10:00:00Z') })
    await store.post({ role: 'agent', body: 'Noted.', at: new Date('2026-12-03T10:00:05Z') })
    return store
  }

  it('writes only the changes, moves the watermark, and records the pass', async () => {
    const store = await talked()
    expect(await dreamDue(store, now)).toBe(true)
    let seen = ''
    const run = await dream(
      deps(store, async ({ user }) => {
        seen = user
        return { notes: [{ topic: 'no-agencies', note: 'Never staffing agencies (said 3 Dec 2026).' }] }
      }),
      now,
    )
    expect(run.outcome).toBe('written')
    expect(seen).toContain('never staffing agencies please')
    expect((await store.notes()).map((entry) => [entry.topic, entry.source])).toEqual([['no-agencies', 'dream']])
    expect(await store.lastDreamedAt()).toBe(now.toISOString())
    expect((await store.dreamRuns())[0].outcome).toBe('written')
    expect(await dreamDue(store, new Date(now.getTime() + 1000))).toBe(false)
  })

  it('keeps the notes when a non-empty memory comes back empty', async () => {
    const store = await talked()
    await store.writeNote('pref', 'Mornings.', 'agent')
    const run = await dream(deps(store, async () => ({ notes: [] })), now)
    expect(run.outcome).toBe('kept_on_empty')
    expect((await store.notes()).map((entry) => entry.topic)).toEqual(['pref'])
  })

  it('leaves the watermark alone when the model fails, so the pass is retried after a wait', async () => {
    const store = await talked()
    const run = await dream(
      deps(store, async () => {
        throw new Error('down')
      }),
      now,
    )
    expect(run.outcome).toBe('model_failed')
    expect(await store.lastDreamedAt()).toBeNull()
    expect(await dreamDue(store, now)).toBe(false)
    expect(await dreamDue(store, new Date(now.getTime() + BACKOFF_BASE_MS + 1))).toBe(true)
  })

  it('only moves the watermark when they said nothing', async () => {
    const store = new MemoryChatStore()
    await store.post({ role: 'agent', body: 'Hello?', at: new Date('2026-12-03T10:00:00Z') })
    const run = await dream(deps(store, async () => ({ notes: [{ topic: 'x', note: 'y' }] })), now)
    expect(run.outcome).toBe('no_user_turns')
    expect(await store.notes()).toEqual([])
  })
})
