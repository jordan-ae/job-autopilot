import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { chatEnv } from '../config.js'
import { runChatTurn } from '../harness.js'
import { endpointFor, keyFor, streamStep } from '../models.js'
import { CASES, evalWorld, judge, type Case } from './cases.js'

/**
 * The live eval: every case, several times, against a real model. Skipped
 * unless CHAT_EVAL=1 (npm run eval:chat). With a baseline.json beside this
 * file, a case fails when it does clearly worse than its baseline (by more
 * than one run in three); CHAT_EVAL_WRITE_BASELINE=1 keeps this run as it.
 */

const LIVE = process.env.CHAT_EVAL === '1'
const RUNS = Math.max(1, Number(process.env.CHAT_EVAL_RUNS ?? 3))
const MODELS = (process.env.CHAT_EVAL_MODELS ?? chatEnv.model).split(',').map((name) => name.trim()).filter(Boolean)
const CHECKS = process.env.CHAT_EVAL_CHECKS === 'core' ? 'core' : 'all'
const BASELINE = join(dirname(fileURLToPath(import.meta.url)), 'baseline.json')
/** Clearly worse: more than one run in three. */
const SLACK = 0.34

const baseline: Record<string, Record<string, number>> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
const scores: Record<string, Record<string, number>> = {}
const failures: string[] = []

async function once(c: Case, model: string): Promise<string[]> {
  const { world, tools, calls, now } = await evalWorld(c)
  const result = await runChatTurn(c.message, world, {
    complete: (args) => streamStep(args),
    now: () => now,
    tools,
    model,
    // The model on its own: no fallback to lean on.
    fallbackModel: model,
    maxSteps: chatEnv.maxSteps,
    checks: CHECKS,
  })
  return judge(c, result.ok ? result.reply.body : '', calls).concat(result.ok ? [] : [`no reply: ${result.error}`])
}

describe.skipIf(!LIVE)('chat eval (live model)', () => {
  for (const model of MODELS) {
    const keyed = !!endpointFor(model).apiKey
    describe(model, () => {
      for (const c of CASES) {
        it.skipIf(!keyed).concurrent(`${c.id}: ${c.name}`, async () => {
          let passed = 0
          for (let run = 0; run < RUNS; run++) {
            const problems = await once(c, model).catch((error: Error) => [`error: ${error.message}`])
            if (problems.length === 0) passed += 1
            else failures.push(`${model} ${c.id} #${run + 1}: ${problems.join('; ')}`)
          }
          const score = Math.round((passed / RUNS) * 100) / 100
          ;(scores[model] ??= {})[c.id] = score
          const bar = baseline[model]?.[c.id]
          if (bar !== undefined && process.env.CHAT_EVAL_WRITE_BASELINE !== '1') expect(score, `${c.id} scored ${score}, baseline ${bar}`).toBeGreaterThanOrEqual(bar - SLACK)
        }, 600_000)
      }
      if (!keyed) it(`needs ${keyFor(model)}`, () => {})
    })
  }

  afterAll(() => {
    for (const [model, byCase] of Object.entries(scores)) {
      const values = Object.values(byCase)
      const total = values.reduce((sum, value) => sum + value, 0)
      console.log(`\n${model}: ${Math.round(total * RUNS)}/${values.length * RUNS} runs passed (checks: ${CHECKS})`)
    }
    if (failures.length) console.log(`\n${failures.join('\n')}`)
    if (process.env.CHAT_EVAL_WRITE_BASELINE === '1') {
      writeFileSync(BASELINE, `${JSON.stringify({ ...baseline, ...scores }, null, 2)}\n`)
      console.log(`\nBaseline written to ${BASELINE}`)
    }
  })
})
