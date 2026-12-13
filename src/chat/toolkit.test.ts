import { describe, expect, it } from 'vitest'
import { newAttempt, type Attempt } from '../attempt.js'
import { MemoryStore } from '../store/memory.js'
import { testPerson } from '../test/chat.js'
import { chatState, type SessionMode } from './context.js'
import { historyMessages } from './prompt.js'
import type { RunResult } from './runner.js'
import { applicationsNow } from './status.js'
import { MemoryChatStore } from './store.js'
import { asksToAct, TOOLS, type ToolContext } from './toolkit.js'
import type { ChatMessage } from './types.js'

/** The tools on their own, with a fake browser. Companies are made up. */

const NOW = new Date('2026-12-03T10:00:00Z')
const tool = (name: string) => TOOLS.find((entry) => entry.name === name)!

async function context(mode: SessionMode, message = 'send it') {
  const store = new MemoryStore()
  const person = testPerson()
  const runs: string[] = []
  const ctx: ToolContext = {
    store,
    chat: new MemoryChatStore(),
    person,
    jobs: [],
    mode,
    now: NOW,
    state: await chatState({ store, person, mode, jobs: [], now: NOW }),
    message,
    words: null,
    run: async (id): Promise<RunResult> => {
      runs.push(id)
      return { ok: true, standing: 'sent', status: 'sent', confirmation: 'Thanks for applying!' }
    },
  }
  return { ctx, store, person, runs }
}

async function existing(store: MemoryStore, status: Attempt['status'], extra: Partial<Attempt> = {}): Promise<Attempt> {
  await store.savePosting({ id: 'job-1', company: 'Northwind', role: 'Frontend Engineer', location: 'Remote', apply_url: 'https://jobs.lever.co/northwind/abc', source_id: null, ats: 'lever', ats_job_id: 'northwind:abc', description: '', found_on: null, active: true })
  const attempt = { ...newAttempt({ id: 'a1', userId: 'sam', jobId: 'job-1', targetUrl: 'https://jobs.lever.co/northwind/abc', tailoredDocumentId: 'doc', now: NOW }), status, ...extra }
  await store.createAttempt(attempt)
  return attempt
}

describe('asksToAct', () => {
  it('reads a plain request as a go and a question about it as not one', () => {
    expect(asksToAct('send it')).toBe(true)
    expect(asksToAct('yes please')).toBe(true)
    expect(asksToAct('the Northwind one')).toBe(true)
    expect(asksToAct('is it sent?')).toBe(false)
    expect(asksToAct('when did it start')).toBe(false)
  })
})

describe('apply: sending', () => {
  it('sends one held for their go in a submit session', async () => {
    const { ctx, store, runs } = await context('submit')
    await existing(store, 'awaiting_approval', { dry_run: false })
    const out = await tool('apply').run({ application_id: 'a1' }, ctx)
    expect(out.ok).toBe(true)
    expect(runs).toEqual(['a1'])
    expect((await store.getAttempt('a1'))?.approved_at).toBeTruthy()
    expect(out.result.employer_said).toBe('Thanks for applying!')
  })

  it('refuses to send anything in a dry run or a rehearsal, and says how to send', async () => {
    for (const mode of ['dry_run', 'rehearse'] as const) {
      const { ctx, store, runs } = await context(mode)
      await existing(store, 'awaiting_approval', { dry_run: false })
      const out = await tool('apply').run({ application_id: 'a1' }, ctx)
      expect(out.ok).toBe(false)
      expect(out.result.code).toBe('session_mode')
      expect(String(out.result.error)).toMatch(/--submit/)
      expect(runs).toEqual([])
    }
  })

  it('starts a fresh run for one checked in an earlier dry run, carrying its answers, and drops the old one', async () => {
    const { ctx, store, runs } = await context('submit')
    await existing(store, 'awaiting_approval', { executor: 'assisted', dry_run: true, payload: { questions: [{ id: 'q1', label: 'Notice?', type: 'text', required: true, answer: '14' }] } as Attempt['payload'] })
    const out = await tool('apply').run({ application_id: 'a1' }, ctx)
    expect(out.ok).toBe(true)
    expect(out.result.replaces).toBe('a1')
    const fresh = await store.getAttempt(runs[0])
    expect(fresh?.dry_run).toBe(false)
    expect(fresh?.payload.questions?.[0].answer).toBe('14')
    expect((await store.getAttempt('a1'))?.status).toBe('abandoned')
  })

  it('never sends again once submit was pressed', async () => {
    const { ctx, store, runs } = await context('submit')
    await existing(store, 'unconfirmed')
    const out = await tool('apply').run({ application_id: 'a1' }, ctx)
    expect(out.ok).toBe(false)
    expect(String(out.result.error)).toMatch(/apply twice/)
    expect(runs).toEqual([])
  })

  it('skips, and records one they filed themselves', async () => {
    const { ctx, store } = await context('dry_run', 'skip it')
    await existing(store, 'needs_input')
    expect((await tool('apply').run({ application_id: 'a1', action: 'mark_filed' }, ctx)).ok).toBe(true)
    expect((await store.getAttempt('a1'))?.status).toBe('submitted')
    expect((await tool('apply').run({ application_id: 'a1', action: 'skip' }, ctx)).ok).toBe(false)
  })
})

describe('update_search and remember', () => {
  it('edits lists in place and writes them to the profile file', async () => {
    const { ctx, person } = await context('dry_run', 'also avoid gambling, and add UI Engineer')
    const out = await tool('update_search').run({ add_avoided_keywords: ['gambling'], add_target_roles: ['UI Engineer'] }, ctx)
    expect(out.ok).toBe(true)
    const file = person.file()
    expect(file.settings?.excludedKeywords).toEqual(['crypto', 'gambling'])
    expect(file.targeting?.[0].targetTitles).toEqual(['Frontend Engineer', 'UI Engineer'])
  })

  it('keeps a note and reads it back by topic', async () => {
    const { ctx } = await context('dry_run', 'never apply to staffing agencies')
    expect((await tool('remember').run({ topic: 'No agencies', note: 'Never staffing agencies.' }, ctx)).ok).toBe(true)
    const read = await tool('recall').run({ topic: 'no-agencies' }, ctx)
    expect(JSON.stringify(read.result)).toContain('Never staffing agencies.')
  })

  it('says there are no postings when none were loaded', async () => {
    const { ctx } = await context('dry_run', 'find me jobs')
    const out = await tool('find_jobs').run({}, ctx)
    expect(out.ok).toBe(false)
    expect(String(out.result.error)).toMatch(/--jobs/)
  })
})

describe('historyMessages', () => {
  it('replays the tool calls behind a recent reply, and shows each application with its status now', async () => {
    const { store } = await context('dry_run')
    await existing(store, 'submitted')
    const rows: ChatMessage[] = [
      { id: 'u1', role: 'user', body: 'apply to Northwind', payload: {}, createdAt: '2026-12-03T09:00:00Z' },
      {
        id: 'r1',
        role: 'agent',
        body: 'Filled and checked; waiting for your go.',
        payload: { trace: [{ id: 'c1', name: 'apply', args: { job_id: 'job-1' }, result: '{"application_id":"a1"}', ok: true }], applications: ['a1'] },
        createdAt: '2026-12-03T09:01:00Z',
      },
    ]
    const messages = historyMessages(rows, await applicationsNow(store, 'sam', ['a1']))
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(String(messages[3].content)).toMatch(/\[since then: .*Northwind.*sent/)
  })
})
