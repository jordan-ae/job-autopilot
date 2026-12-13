import { env } from '../config.js'

/**
 * The chat's settings, from the environment. The model runs the turn; a step
 * that errors, or a reply that keeps failing its checks, falls back to the
 * other one. Which provider serves a model is read from its name (models.ts).
 */

const number = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined || value === '' ? NaN : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const model = process.env.CHAT_MODEL || 'accounts/fireworks/models/minimax-m3'
const onDefaultProvider = (name: string) => !/^(anthropic|openrouter)\//.test(name)

export const chatEnv = {
  /** MiniMax M3 on Fireworks: it led the chat eval on tools, voice and price when this was written. */
  model,
  fallbackModel: process.env.CHAT_FALLBACK_MODEL || 'accounts/fireworks/models/deepseek-v4p1-flash',
  /** Dreaming goes through the structured-output client (ai/llm.ts), which speaks to LLM_BASE_URL only. */
  dreamModel: process.env.CHAT_DREAM_MODEL || (onDefaultProvider(model) ? model : env.fireworksModel),
  /** Tool rounds in one turn before the model must answer. */
  maxSteps: Math.max(1, number(process.env.CHAT_MAX_STEPS, 8)),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY ?? '',
}
