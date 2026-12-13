import type { FileValue, FillResult, FillValue } from 'ats-form-fill'
import type { ChallengeKind, FieldKind, FormAts, FormField, PageClassification } from 'ats-form-fill'
import { planFill, type FillStep, type LeftField, type PlanInput } from '../plan/plan.js'
import type { ApplicationProfile, ApplyQuestion } from '../types.js'
import type { FormDriver } from './driver.js'

/**
 * One pass over an open application form: look, fill, read everything back,
 * look again. Never presses submit: there is no call here that could (the
 * one press is submit.ts's). What to make of the result is gates.ts's job.
 *
 * A CAPTCHA or any other challenge is never solved, clicked or waited out: a
 * check made for a person is the applicant's to clear. The run records what it
 * saw, and the gates hand the filled form back at once.
 */

/** The job, CV and profile overrides ride along: the page asks things the
 * prepare step never saw, and they are answered from the same data. */
export interface PageRunInput extends Pick<PlanInput, 'job' | 'resume' | 'overrides'> {
  ats: FormAts
  questions: ApplyQuestion[]
  profile: ApplicationProfile
  company: string
  coverLetterText: string
  documents: { resume: FileValue; coverLetter: FileValue | null }
  /** The agent route's form: the one host it may be on (gates.ts onFormHost). */
  hosts?: string[]
}

/** The challenges on screen that a person would have to clear. */
export interface ChallengeLog {
  seen: boolean
  kinds: ChallengeKind[]
}

export interface FilledField {
  key: string
  label: string
  kind: FieldKind
  required: boolean
  source: FillStep['source']
  ok: boolean
  /** What the control showed straight after it was filled. */
  observed: string
  reason: string
  /** What was meant to go in, as the control would show it ('checked' for a
   * ticked box, the file's name for a document). The submit gates compare the
   * final read-back with this. */
  planned: string
  /** Typeaheads only, from the plan. */
  pick?: FillStep['pick']
  /** Where the value came from, for the submit gates' source check. */
  questionId?: string
  fieldKey?: string
  layer?: FillStep['layer']
}

export interface ReadBack {
  key: string
  label: string
  kind: FieldKind
  required: boolean
  /** What the control shows once everything is in. */
  observed: string
}

export interface PageRun {
  before: PageClassification
  /** Empty when the page was not a form to begin with. */
  fields: FormField[]
  filled: FilledField[]
  left: LeftField[]
  readBack: ReadBack[]
  after: PageClassification
  /** The page's address at the end, for the host guard. */
  finalUrl: string
  fillMs: number
  challenge: ChallengeLog
  /** From the input: set for an agent-route form, whose host is not one of FORM_HOSTS. */
  hosts?: string[]
}

const blockingKinds = (page: PageClassification): ChallengeKind[] =>
  page.challenges.filter((signal) => signal.state === 'blocking').map((signal) => signal.kind)

/** Record the challenges a page shows. Nothing waits on, clicks or clears them. */
function noteChallenges(page: PageClassification, log: ChallengeLog): PageClassification {
  const kinds = blockingKinds(page)
  if (kinds.length === 0) return page
  log.seen = true
  for (const kind of kinds) if (!log.kinds.includes(kind)) log.kinds.push(kind)
  return page
}

/** How long the page gets to commit the last value before it is read back. */
const SETTLE_MS = 800

export async function runPage(driver: FormDriver, input: PageRunInput, now: () => number = Date.now): Promise<PageRun> {
  const challenge: ChallengeLog = { seen: false, kinds: [] }
  const before = noteChallenges(await driver.classifyPage(), challenge)
  // A wall, a closed posting or an error page: nothing is typed into it.
  if (before.state !== 'form') {
    return { before, fields: [], filled: [], left: [], readBack: [], after: before, finalUrl: driver.url(), fillMs: 0, challenge, ...(input.hosts ? { hosts: input.hosts } : {}) }
  }

  const fields = await driver.extractFormFields()
  const byKey = new Map(fields.map((field) => [field.key, field]))
  const plan = planFill({
    ats: input.ats,
    fields,
    questions: input.questions,
    profile: input.profile,
    company: input.company,
    hasCoverLetter: input.documents.coverLetter !== null,
    coverLetterText: input.coverLetterText,
    job: input.job,
    resume: input.resume,
    overrides: input.overrides,
  })

  const started = now()
  const filled: FilledField[] = []
  for (const step of plan.steps) {
    const value = resolveValue(step, input.documents)
    if (value === null) continue
    const result: FillResult & { typed?: string } = await driver.fillField(step, value, step.pick ? { pick: step.pick } : {})
    filled.push({
      key: step.key,
      label: step.label,
      kind: step.kind,
      required: byKey.get(step.key)?.required ?? false,
      source: step.source,
      ok: result.ok,
      observed: result.observed,
      reason: result.reason,
      // What was meant to go in: the answer, or the form of it the control
      // takes when the fill engine says so (a number box gets "60000", not
      // "60000 USD"), so the read-back is checked against what was typed.
      planned: result.typed ?? plannedText(step, value),
      ...(step.pick ? { pick: step.pick } : {}),
      ...(step.questionId ? { questionId: step.questionId } : {}),
      ...(step.fieldKey ? { fieldKey: step.fieldKey } : {}),
      ...(step.layer ? { layer: step.layer } : {}),
    })
  }
  const fillMs = now() - started

  await driver.settle(SETTLE_MS)
  const readAll = async () => {
    const values: ReadBack[] = []
    for (const field of fields) {
      values.push({ key: field.key, label: field.label, kind: field.kind, required: field.required, observed: await driver.readField(field) })
    }
    return values
  }
  const readBack = await readAll()
  const after = noteChallenges(await driver.classifyPage(), challenge)
  return { before, fields, filled, left: plan.left, readBack, after, finalUrl: driver.url(), fillMs, challenge, ...(input.hosts ? { hosts: input.hosts } : {}) }
}

function resolveValue(step: FillStep, documents: PageRunInput['documents']): FillValue | null {
  if (typeof step.value === 'object' && !Array.isArray(step.value)) {
    return step.value.file === 'resume' ? documents.resume : documents.coverLetter
  }
  return step.value
}

/** A planned value as readField would show it once it took. */
export function plannedText(step: Pick<FillStep, 'kind'>, value: FillValue): string {
  if (typeof value === 'object' && !Array.isArray(value)) return value.fileName
  if (Array.isArray(value)) return value.join(' | ')
  if (typeof value === 'boolean') {
    if (step.kind === 'checkbox') return value ? 'checked' : ''
    return value ? 'Yes' : 'No'
  }
  return value
}
