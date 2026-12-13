import { describe, expect, it } from 'vitest'
import { poolJob } from '../selection/select.js'
import { MemoryStore } from '../store/memory.js'
import { testPerson } from '../test/chat.js'
import { CORRECTION, runChatTurn, WRONG_NOTE, type ChatWorld, type HarnessDeps } from './harness.js'
import type { CompleteArgs, ModelStep } from './models.js'
import type { RunResult } from './runner.js'
import { MemoryChatStore } from './store.js'
import { TOOLS } from './toolkit.js'

/**
 * The turn loop with a scripted model and a fake browser: nothing here talks
 * to a model or opens a page. Companies and people are made up.
 */

const NOW = new Date('2026-12-03T10:00:00Z')
const call = (name: string, args: Record<string, unknown>, id = `c-${name}`): ModelStep => ({ content: '', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })
const say = (content: string): ModelStep => ({ content, toolCalls: [] })

function world(run: (id: string) => Promise<RunResult> = async () => ({ ok: true, standing: 'checked', status: 'filled and checked, not sent' })) {
  const runs: string[] = []
  const w: ChatWorld = {
    store: new MemoryStore(),
    chat: new MemoryChatStore(),
    person: testPerson(),
    jobs: [poolJob({ id: 'job-1', company: 'Northwind', role: 'Frontend Engineer', location: 'Remote', apply_url: 'https://jobs.lever.co/northwind/abc123' })],
    mode: 'dry_run',
    words: null,
    run: async (id) => {
      runs.push(id)
      return run(id)
    },
  }
  return { w, runs }
}

/** A model that answers from a script, recording what it was asked. */
function scripted(steps: Array<ModelStep | Error>) {
  const seen: CompleteArgs[] = []
  const deps: HarnessDeps = {
    complete: async (args) => {
      seen.push({ ...args, messages: [...args.messages] })
      const next = steps.shift()
      if (!next) throw new Error('script ran out')
      if (next instanceof Error) throw next
      return next
    },
    now: () => NOW,
    tools: TOOLS,
    model: 'main',
    fallbackModel: 'fallback',
    maxSteps: 4,
  }
  return { deps, seen }
}

describe('runChatTurn', () => {
  it('runs the tools the model calls, then keeps the reply with its trace and the applications it touched', async () => {
    const { w, runs } = world()
    const { deps, seen } = scripted([call('apply', { job_id: 'job-1' }), say('Filled the Northwind form and checked it; nothing was sent in this dry run.')])
    const steps: string[] = []
    const result = await runChatTurn('apply to the Northwind one', w, deps, { onStep: (step) => steps.push(`${step.state}:${step.label}`) })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(runs).toHaveLength(1)
    expect(result.trace.map((entry) => [entry.name, entry.ok])).toEqual([['apply', true]])
    expect(result.reply.payload.applications).toEqual([runs[0]])
    expect(steps).toEqual(['running:Starting the application in the browser', 'done:Starting the application in the browser'])
    // The model saw the tool's result before answering.
    expect(seen[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c-apply' })
    const rows = await w.chat.recent()
    expect(rows.map((row) => row.role)).toEqual(['user', 'agent'])
    expect((await w.store.getAttempt(runs[0]))?.dry_run).toBe(true)
  })

  it('refuses to apply when they only asked about it', async () => {
    const { w, runs } = world()
    const { deps } = scripted([call('apply', { job_id: 'job-1' }), say("It hasn't been started. Want me to apply to Northwind?")])
    const result = await runChatTurn('did the Northwind one go out?', w, deps)
    expect(runs).toEqual([])
    expect(result.trace[0].result).toContain('not_asked')
  })

  it('sends a reply that fails a check back with the reason, and keeps the rewrite', async () => {
    const { w } = world()
    const { deps, seen } = scripted([say('You have 9 applications waiting.'), say('Nothing is waiting on you right now.')])
    const result = await runChatTurn('anything waiting?', w, deps)
    expect(result.ok && result.reply.body).toBe('Nothing is waiting on you right now.')
    expect(result.ok && result.rewrites).toBe(1)
    expect(String(seen[1].messages.at(-1)?.content)).toMatch(/not sent because .*9/)
  })

  it('hands over to the fallback model when the model errors', async () => {
    const { w } = world()
    const { deps, seen } = scripted([new Error('503'), say('Hello! What are you looking for?')])
    const result = await runChatTurn('hi', w, deps)
    expect(result.ok && result.model).toBe('fallback')
    expect(seen.map((args) => args.model)).toEqual(['main', 'fallback'])
  })

  it('posts nothing when every draft fails, and says why', async () => {
    const { w } = world()
    const { deps } = scripted([say('9'), say('9'), say('9'), say('9')])
    const result = await runChatTurn('hi', w, deps)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toMatch(/every draft failed/)
    expect((await w.chat.recent()).map((row) => row.role)).toEqual(['user'])
  })

  it('must answer once the tool rounds run out', async () => {
    const { w } = world()
    const { deps, seen } = scripted([...Array.from({ length: 4 }, () => call('applications', {})), say('You have no applications yet.')])
    const result = await runChatTurn('what do I have?', w, deps)
    expect(result.ok).toBe(true)
    expect(seen.at(-1)?.toolChoice).toBe('none')
  })

  it('corrects an earlier message that said something was in flight when nothing is', async () => {
    const { w } = world()
    await w.chat.post({ role: 'user', body: 'send it', at: new Date('2026-12-03T09:00:00Z') })
    await w.chat.post({ role: 'agent', body: 'Northwind is first in line and going out in the run I just started.', at: new Date('2026-12-03T09:00:05Z') })
    const { deps, seen } = scripted([say('I was wrong earlier: nothing was started, and nothing was sent.')])
    await runChatTurn('so was it sent?', w, deps)
    expect(String(seen[0].messages[0].content)).toContain(CORRECTION)
    expect(seen[0].messages.some((message) => String(message.content ?? '').includes(WRONG_NOTE))).toBe(true)
  })

  it('keeps going when a hook throws', async () => {
    const { w } = world()
    const { deps } = scripted([call('applications', {}), say('You have no applications yet.')])
    const result = await runChatTurn('what do I have?', w, deps, {
      onStep: () => {
        throw new Error('terminal gone')
      },
    })
    expect(result.ok).toBe(true)
  })
})
