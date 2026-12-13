import { env } from '../config.js'
import { modelParams } from '../ai/llm.js'
import { chatEnv } from './config.js'

/**
 * The chat's model client: the OpenAI chat-completions format (tools,
 * streaming) over plain fetch, to whichever provider the model's name says:
 *
 *   anthropic/claude-opus-5-5     Anthropic's OpenAI-compatible endpoint, ANTHROPIC_API_KEY
 *   openrouter/<vendor>/<model>   OpenRouter, OPENROUTER_API_KEY
 *   anything else                 LLM_BASE_URL with LLM_API_KEY (Fireworks by default)
 */

export type Provider = 'default' | 'anthropic' | 'openrouter'

export interface ToolCallMessage {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ChatCompletionMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCallMessage[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ToolSpec {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ToolCallRequest {
  id: string
  name: string
  arguments: string
}

export interface ModelStep {
  content: string
  toolCalls: ToolCallRequest[]
  /** The model's reasoning for this step, when it gives one. */
  reasoning?: string
}

export interface CompleteArgs {
  model: string
  messages: ChatCompletionMessage[]
  tools: ToolSpec[]
  toolChoice: 'auto' | 'none'
  /** Each piece of reasoning as it streams in. */
  onReasoning?: (delta: string) => void
}

export interface Endpoint {
  provider: Provider
  /** The id the provider takes, prefix removed. */
  id: string
  baseUrl: string
  apiKey: string
}

export function endpointFor(name: string): Endpoint {
  if (name.startsWith('anthropic/')) return { provider: 'anthropic', id: name.slice('anthropic/'.length), baseUrl: 'https://api.anthropic.com/v1', apiKey: chatEnv.anthropicApiKey }
  if (name.startsWith('openrouter/')) return { provider: 'openrouter', id: name.slice('openrouter/'.length), baseUrl: 'https://openrouter.ai/api/v1', apiKey: chatEnv.openrouterApiKey }
  return { provider: 'default', id: name, baseUrl: env.llmBaseUrl.replace(/\/$/, ''), apiKey: env.llmApiKey }
}

/** The environment variable a model needs, for messages and the eval's skip. */
export function keyFor(name: string): string {
  const { provider } = endpointFor(name)
  return provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'LLM_API_KEY'
}

/**
 * Sampling per provider. Anthropic's OpenAI-compatible endpoint rejects a
 * temperature below 1 on Claude 5 models, and their thinking counts toward
 * the output, so it gets no temperature and room to think.
 */
export function providerParams(provider: Provider, model: string): { max_tokens: number; temperature?: number; reasoning_effort?: 'none' | 'low' } {
  if (provider === 'anthropic') return { max_tokens: 8000 }
  return { max_tokens: 1500, temperature: 0.4, ...(provider === 'default' ? modelParams(model) : {}) }
}

type StreamDelta = {
  reasoning_content?: string | null
  reasoning?: string | null
  content?: string | null
  tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>
}

/** The `data:` payloads of a server-sent event stream, as they arrive. */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line.startsWith('data:')) yield line.slice(5).trim()
    }
  }
  const last = buffer.trim()
  if (last.startsWith('data:')) yield last.slice(5).trim()
}

/**
 * One model step, streamed so its reasoning can be shown while it thinks;
 * the step itself is assembled from the deltas. Throws on a missing key, an
 * HTTP error or a timeout: the harness decides about falling back.
 */
export async function streamStep(args: CompleteArgs, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<ModelStep> {
  const target = endpointFor(args.model)
  if (!target.apiKey) throw new Error(`${keyFor(args.model)} is not set`)
  const response = await (options.fetchImpl ?? fetch)(`${target.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: target.id,
      messages: args.messages,
      tools: args.tools,
      tool_choice: args.toolChoice,
      ...providerParams(target.provider, args.model),
      stream: true,
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 90_000),
  })
  if (!response.ok || !response.body) throw new Error(`${response.status}: ${(await response.text()).slice(0, 300)}`)
  let content = ''
  let reasoning = ''
  const calls = new Map<number, ToolCallRequest>()
  for await (const data of events(response.body)) {
    if (!data || data === '[DONE]') continue
    let chunk: { choices?: Array<{ delta?: StreamDelta }> }
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    const delta = chunk.choices?.[0]?.delta
    if (!delta) continue
    // Fireworks says reasoning_content, OpenRouter reasoning.
    const thought = delta.reasoning_content ?? delta.reasoning
    if (thought) {
      reasoning += thought
      args.onReasoning?.(thought)
    }
    if (delta.content) content += delta.content
    for (const call of delta.tool_calls ?? []) {
      const entry = calls.get(call.index) ?? { id: '', name: '', arguments: '' }
      if (call.id) entry.id = call.id
      if (call.function?.name) entry.name += call.function.name
      if (call.function?.arguments) entry.arguments += call.function.arguments
      calls.set(call.index, entry)
    }
  }
  return {
    content,
    reasoning,
    toolCalls: [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, call]) => call.name)
      .map(([index, call]) => ({ id: call.id || `call_${index}`, name: call.name, arguments: call.arguments || '{}' })),
  }
}
