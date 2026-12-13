import { afterEach, describe, expect, it, vi } from 'vitest'

/** The streaming client, against a canned SSE body: no network. */

function sse(events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('streamStep', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('assembles text, reasoning and tool calls from the stream', async () => {
    vi.stubEnv('LLM_API_KEY', 'test-key')
    vi.resetModules()
    const { streamStep } = await import('./models.js')
    const thinking: string[] = []
    let sent: Record<string, unknown> = {}
    const step = await streamStep(
      { model: 'some-model', messages: [{ role: 'user', content: 'hi' }], tools: [], toolChoice: 'auto', onReasoning: (delta) => thinking.push(delta) },
      {
        fetchImpl: (async (_url: string, init: RequestInit) => {
          sent = JSON.parse(String(init.body))
          return sse([
            { choices: [{ delta: { reasoning_content: 'They want ' } }] },
            { choices: [{ delta: { reasoning_content: 'jobs.' } }] },
            { choices: [{ delta: { content: 'Looking' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'find_jobs', arguments: '{"how_' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'many":3}' } }] } }] },
          ])
        }) as typeof fetch,
      },
    )
    expect(sent.stream).toBe(true)
    expect(sent.model).toBe('some-model')
    expect(step.content).toBe('Looking')
    expect(thinking.join('')).toBe('They want jobs.')
    expect(step.toolCalls).toEqual([{ id: 'call_1', name: 'find_jobs', arguments: '{"how_many":3}' }])
  })

  it('says which key is missing', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.resetModules()
    const { streamStep } = await import('./models.js')
    await expect(streamStep({ model: 'anthropic/claude-opus-5-5', messages: [], tools: [], toolChoice: 'auto' })).rejects.toThrow(/ANTHROPIC_API_KEY/)
  })
})
