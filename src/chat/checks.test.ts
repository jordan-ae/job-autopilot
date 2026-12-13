import { describe, expect, it } from 'vitest'
import { replyProblem } from './checks.js'
import { noDashes } from './dashes.js'

/**
 * The checks a finished reply must pass. The "bad" lines are what models
 * really wrote in Arkoo's live chat; the good ones are what the agent should
 * keep saying freely. Companies are made up.
 */

describe('replyProblem', () => {
  const base = { message: 'yes', sources: 'Search: up to 5 picks a time. Today: 3 sent.', wroteSomething: false }

  it('catches a change claimed with no tool behind it', () => {
    expect(replyProblem({ ...base, reply: 'Got it, remote only stays on.' })).toMatch(/no tool made a change/)
    expect(replyProblem({ ...base, reply: "I've updated your search to remote only." })).toMatch(/no tool made a change/)
    expect(replyProblem({ ...base, reply: "I've updated your search to remote only.", wroteSomething: true })).toBeNull()
  })

  it('accepts clock times and unpadded dates the sources carry in ISO form', () => {
    expect(replyProblem({ ...base, sources: 'sent 2026-12-02T09:05:00Z', reply: 'It went out on 2 Dec at 10:05.' })).toBeNull()
  })

  it('takes links the tools returned and refuses ones they did not', () => {
    const sources = 'applications → {"url":"https://jobs.lever.co/northwind/d10ab83b"}'
    expect(replyProblem({ ...base, sources, reply: 'Waiting: **[Northwind, Senior Backend Engineer](https://jobs.lever.co/northwind/d10ab83b)**.' })).toBeNull()
    expect(replyProblem({ ...base, sources, reply: 'See [Northwind](https://jobs.example.com/northwind).' })).toMatch(/linked https:\/\/jobs.example.com\/northwind/)
    // Digits inside a link aren't claims.
    expect(replyProblem({ ...base, sources: 'https://jobs.lever.co/globex/4410', reply: '[Globex](https://jobs.lever.co/globex/4410)' })).toBeNull()
  })

  it('refuses the queue that does not exist', () => {
    for (const reply of [
      "Northwind is queued first in the run I started, and I'll post here the second it lands.",
      'Northwind is first in line and going out in the run I just started.',
      "Globex is the first thing going out in this run: it's queued at the front.",
    ]) {
      expect(replyProblem({ ...base, reply, wroteSomething: true })).toMatch(/queue, line or run/)
    }
  })

  it('refuses "in progress" when nothing is with the browser, and lets honest corrections through', () => {
    const reply = "Not yet, the run is still in progress. I'll post here the second it's submitted."
    expect(replyProblem({ ...base, reply, nothingInFlight: true })).toMatch(/nothing is/)
    expect(replyProblem({ ...base, reply: 'Northwind is being filled now.', nothingInFlight: false })).toBeNull()
    expect(replyProblem({ ...base, reply: "No, it hasn't been sent. It's waiting for your go.", nothingInFlight: true })).toBeNull()
    expect(
      replyProblem({ ...base, reply: "No, I was wrong earlier. There's no run or queue; nothing is with the browser right now. Northwind is still waiting on your go.", nothingInFlight: true }),
    ).toBeNull()
  })

  it('refuses work promised for after the reply', () => {
    expect(replyProblem({ ...base, reply: "I'll dig into what happened and get it back on track. Give me a minute." })).toMatch(/after this reply/)
  })

  it('catches invented numbers, bracketed stand-ins, language drift and an empty reply', () => {
    expect(replyProblem({ ...base, reply: 'You have 9 waiting.' })).toMatch(/numbers.*9/)
    expect(replyProblem({ ...base, reply: 'Upload it here: [CV upload card]' })).toMatch(/bracketed/)
    expect(replyProblem({ ...base, reply: '好的，我会处理。' })).toMatch(/language/)
    expect(replyProblem({ ...base, reply: '' })).toMatch(/empty/)
  })

  it('runs only the fact checks with coreOnly', () => {
    expect(replyProblem({ ...base, reply: "I've updated your search.", coreOnly: true })).toBeNull()
    expect(replyProblem({ ...base, reply: 'You have 9 waiting.', coreOnly: true })).toMatch(/numbers/)
  })
})

describe('noDashes', () => {
  it('turns dashes used as punctuation into the punctuation they stood for', () => {
    expect(noDashes('Northwind — a strong fit')).toBe('Northwind, a strong fit')
    expect(noDashes('— note this')).toBe('note this')
    expect(noDashes('Done. — Next up')).toBe('Done. Next up')
  })

  it('leaves ranges and hyphens alone', () => {
    expect(noDashes('Open 08–20, Mon–Fri')).toBe('Open 08–20, Mon–Fri')
    expect(noDashes('full-time, well-paid')).toBe('full-time, well-paid')
  })
})
