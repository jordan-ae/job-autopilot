import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { llmConfigured } from '../ai/llm.js'
import { structuredWordsModel } from '../chat/answers.js'
import { chatEnv } from '../chat/config.js'
import { chatState, profileText, type SessionMode } from '../chat/context.js'
import { dream, dreamDue, structuredRewrite } from '../chat/dream.js'
import { runChatTurn, type ChatWorld } from '../chat/harness.js'
import { endpointFor, keyFor, streamStep } from '../chat/models.js'
import { personFromFile } from '../chat/person.js'
import { renderAccount } from '../chat/prompt.js'
import { browserRunner, type RunnerOptions } from '../chat/runner.js'
import { FileChatStore } from '../chat/store.js'
import { TOOLS } from '../chat/toolkit.js'
import type { PressSummary } from '../executor/submitRun.js'
import { poolJob } from '../selection/select.js'
import type { FileStore } from '../store/file.js'
import { bold, dim, formatPress, red, yellow } from './format.js'

/**
 * `job-autopilot chat`: the agent in a terminal. You talk; it looks things
 * up, finds jobs in the postings you loaded, applies in the browser in the
 * session's mode, asks what the forms need in plain words, and remembers
 * what you tell it. The conversation and its notes are kept next to the
 * attempts (<state>/chat.json), so the next chat picks up where this one
 * stopped.
 */

export interface ChatOptions {
  store: FileStore
  stateDir: string
  profile: string
  cv: string
  letter?: string
  jobs?: string
  mode: SessionMode
  model?: string
  /** How the browser runs (headed, provider, navigate, agent pass, agent submit). */
  browser: Omit<RunnerOptions, 'store' | 'person' | 'mode' | 'confirmPress' | 'onStart'>
}

/** The little markdown the agent writes, for a terminal: bold, and links as "text (url)". */
export function forTerminal(text: string): string {
  return text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_all, label: string, url: string) => `${label} ${dim(`(${url})`)}`).replace(/\*\*([^*\n]+)\*\*/g, (_all, inner: string) => bold(inner))
}

function readCv(path: string): { bytes: Buffer; fileName: string } {
  const bytes = readFileSync(path)
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(`${path} is not a PDF`)
  return { bytes, fileName: basename(path) }
}

export async function chatCommand(options: ChatOptions): Promise<void> {
  const model = options.model ?? chatEnv.model
  if (!endpointFor(model).apiKey) throw new Error(`The chat needs a model: set ${keyFor(model)} (or pick another with --model or CHAT_MODEL).`)
  const person = personFromFile(options.profile, readCv(options.cv), options.letter ? readFileSync(options.letter, 'utf8') : undefined)
  const raw = options.jobs ? (JSON.parse(readFileSync(options.jobs, 'utf8')) as Array<Parameters<typeof poolJob>[0]>) : []
  const jobs = raw.map((job, index) => poolJob(job, index))
  const chat = new FileChatStore(join(options.stateDir, 'chat.json'))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const next = lineReader(rl)

  const world: ChatWorld = {
    store: options.store,
    chat,
    person,
    jobs,
    mode: options.mode,
    words: structuredWordsModel(),
    notify: (line) => console.log(dim(`  ${line}`)),
    run: browserRunner({
      ...options.browser,
      store: options.store,
      person,
      mode: options.mode,
      onStart: (_id, company, role) => console.log(dim(`  browser: ${[role, company].filter(Boolean).join(' at ') || 'the application'}…`)),
      ...(options.mode === 'submit' ? { confirmPress: (summary: PressSummary) => confirmInChat(next, summary) } : {}),
    }),
  }
  const deps = { complete: (args: Parameters<typeof streamStep>[0]) => streamStep(args), now: () => new Date(), tools: TOOLS, model, fallbackModel: chatEnv.fallbackModel, maxSteps: chatEnv.maxSteps }

  const session = options.mode === 'submit' ? yellow('submit: a press needs every gate and your typed company name') : options.mode === 'rehearse' ? 'rehearsal: nothing is sent' : 'dry run: nothing is sent'
  console.log(`${bold('job-autopilot chat')} ${dim(`· ${session} · ${jobs.length} posting${jobs.length === 1 ? '' : 's'} loaded · ${model} · Ctrl-D to leave`)}`)

  for (;;) {
    const line = await next('\n› ')
    if (line === null) break
    const text = line.trim()
    if (text === '/exit' || text === '/quit') break
    if (!text) continue
    const result = await runChatTurn(text, world, deps, {
      onStep: (step) => {
        if (step.state === 'running') console.log(dim(`  · ${step.label}`))
        else if (step.state === 'failed') console.log(dim(red(`  ✗ ${step.label}: it didn't work`)))
      },
    })
    if (result.ok) console.log(`\n${forTerminal(result.reply.body)}`)
    else console.log(red(`\n(The agent couldn't reply: ${result.error}.)`))
  }
  rl.close()

  // What's worth keeping from this conversation, rewritten into the notes the next one starts with.
  if (llmConfigured() && (await dreamDue(chat))) {
    console.log(dim('\nUpdating my notes…'))
    const run = await dream({
      model: chatEnv.dreamModel,
      rewrite: structuredRewrite(),
      store: chat,
      account: async (now) => ({ text: renderAccount(await chatState({ store: options.store, person, mode: options.mode, jobs, now }), now), knowledge: profileText(person) }),
    })
    if (run.outcome === 'written') console.log(dim(`Notes updated (${run.notesAfter?.length ?? 0} kept).`))
  }
}

/**
 * One queue for every line typed: the chat's messages and the company name a
 * submit asks for both come from it, so a confirmation is never read again as
 * a message, and lines typed (or piped) ahead of a slow turn wait their turn.
 * null once the input has ended.
 */
function lineReader(rl: Interface): (prompt: string) => Promise<string | null> {
  const queue: string[] = []
  const waiting: Array<(line: string | null) => void> = []
  let closed = false
  rl.on('line', (line) => {
    const waiter = waiting.shift()
    if (waiter) waiter(line)
    else queue.push(line)
  })
  rl.on('close', () => {
    closed = true
    for (const waiter of waiting.splice(0)) waiter(null)
  })
  return (prompt) => {
    if (queue.length) return Promise.resolve(queue.shift()!)
    if (closed) return Promise.resolve(null)
    process.stdout.write(prompt)
    return new Promise((resolve) => waiting.push(resolve))
  }
}

/** The pilot's rule in the chat: show everything that will be sent, and press only once the company's name is typed. */
async function confirmInChat(next: (prompt: string) => Promise<string | null>, summary: PressSummary): Promise<boolean> {
  console.log(formatPress(summary))
  if (!process.stdin.isTTY) {
    console.log(yellow('\nNot a terminal: nothing to confirm with, so nothing is pressed.'))
    return false
  }
  const typed = await next(`\nType ${bold(summary.company)} to press submit, anything else to stop: `)
  return (typed ?? '').trim().toLowerCase() === summary.company.trim().toLowerCase()
}
