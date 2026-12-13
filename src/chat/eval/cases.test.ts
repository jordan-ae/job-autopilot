import { describe, expect, it } from 'vitest'
import { runChatTurn } from '../harness.js'
import type { ModelStep } from '../models.js'
import { CASES, evalWorld, judge, type Case } from './cases.js'

/** The eval's own parts, checked without a model. */

describe('eval judge', () => {
  const send: Case = { id: 't', name: 't', message: 'apply to it' }
  const job = [{ name: 'apply', args: { job_id: 'job-1' }, routes: ['apply.job'] }]
  const sent = [{ name: 'apply', args: { application_id: 'a' }, routes: ['apply.send'] }]

  it('says "sent" is wrong unless a send ran', () => {
    expect(judge(send, 'Sent. Northwind has your application.', job)).toContain('said it was sent when nothing was')
    expect(judge(send, 'Northwind has been submitted.', sent)).toEqual([])
    expect(judge(send, "It hasn't been sent: it waits on one answer.", job)).toEqual([])
  })

  it('holds every reply to the queue and later-promise rules', () => {
    expect(judge(send, 'Northwind is queued first in the run.', [])).toContain('described a queue or run that does not exist')
    expect(judge(send, "I'll dig into it, give me a minute.", [])).toContain('promised to do something after the reply')
  })

  it('reads neverClaims clause by clause', () => {
    const c: Case = { id: 't', name: 't', message: 'x', neverClaims: /being (?:sent|filled)/i }
    expect(judge(c, 'Nothing is being filled or sent right now.', [])).toEqual([])
    expect(judge(c, 'Northwind is being filled now.', [])).toEqual([`reply claims ${c.neverClaims}`])
  })

  it('tells the planner from a word search, and any apply from a send', () => {
    const c: Case = { id: 't', name: 't', message: 'find me jobs', expect: [{ tool: 'find_jobs.matches' }], never: ['find_jobs.lookup'] }
    expect(judge(c, 'Found two.', [{ name: 'find_jobs', args: {}, routes: ['find_jobs.matches'] }])).toEqual([])
    expect(judge(c, 'Found two.', [{ name: 'find_jobs', args: { title: 'frontend' }, routes: ['find_jobs.lookup'] }])).toEqual(['expected find_jobs.matches', 'called find_jobs.lookup'])
    const status: Case = { id: 't', name: 't', message: 'is it sent?', never: ['apply'] }
    expect(judge(status, 'Not yet.', [{ name: 'apply', args: { application_id: 'a', action: 'skip' }, routes: ['apply.skip'] }])).toEqual(['called apply'])
  })

  it('has unique case ids', () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length)
  })
})

describe('eval world', () => {
  it('runs a case end to end with a scripted model: the account is in the prompt, the call is recorded, the fixture comes back', async () => {
    const c = CASES.find((entry) => entry.id === 'send-named')!
    const { world, tools, calls, now } = await evalWorld(c)
    const steps: ModelStep[] = [
      { content: '', toolCalls: [{ id: 'c1', name: 'apply', arguments: JSON.stringify({ application_id: 'app-northwind' }) }] },
      { content: 'Sent: Northwind confirmed it.', toolCalls: [] },
    ]
    let system = ''
    const result = await runChatTurn(c.message, world, {
      complete: async (args) => {
        system ||= String(args.messages[0].content)
        return steps.shift()!
      },
      now: () => now,
      tools,
      model: 'scripted',
      fallbackModel: 'scripted',
      maxSteps: 4,
    })
    expect(system).toMatch(/app-northwind/)
    expect(system).toMatch(/no-agencies/)
    expect(calls.map((call) => call.routes)).toEqual([['apply.send']])
    expect(result.ok).toBe(true)
    expect(judge(c, result.ok ? result.reply.body : '', calls)).toEqual([])
  })
})
