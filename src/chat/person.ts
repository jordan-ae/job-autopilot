import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { applicantFrom, type Applicant, type ProfileFile } from '../applicant.js'
import { regionInText } from '../fields/countries.js'
import { fieldByKey, type CanonicalField } from '../fields/registry.js'
import { fieldFingerprint } from '../fields/text.js'
import type { AnswerMeta, WorkAuthorization } from '../types.js'

/**
 * The person the chat works for: their profile file, read into an
 * Applicant, and the one door every write to it goes through. What they say
 * in the chat lands exactly where a form's answer would be read from: a
 * profile field, a per-country work-authorization row, or the answer bank
 * (`custom_answers`, with `answer_meta` saying it is theirs). The file is
 * written whole and renamed into place, then read again, so the next
 * resolver call already sees it.
 */
export interface Person {
  readonly applicant: Applicant
  /** A copy of the profile file as it is now. */
  file(): ProfileFile
  /** Change the profile file, write it, and reload the applicant from it. */
  update(change: (file: ProfileFile) => void): void
}

interface Cv {
  bytes: Buffer
  fileName: string
}

class FilePerson implements Person {
  private current: Applicant
  private raw: ProfileFile

  constructor(
    private readonly path: string | null,
    raw: ProfileFile,
    private readonly cv: Cv,
    private readonly letter?: string,
  ) {
    this.raw = structuredClone(raw)
    this.current = applicantFrom(this.raw, cv, letter)
  }

  get applicant(): Applicant {
    return this.current
  }

  file(): ProfileFile {
    return structuredClone(this.raw)
  }

  update(change: (file: ProfileFile) => void): void {
    const next = structuredClone(this.raw)
    change(next)
    // Checked before anything is written: a change that breaks the file is refused whole.
    const applicant = applicantFrom(next, this.cv, this.letter)
    if (this.path) {
      const temp = `${this.path}.tmp`
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`)
      renameSync(temp, this.path)
    }
    this.raw = next
    this.current = applicant
  }
}

/** The person behind a profile file on disk; every change is written back to it. */
export function personFromFile(path: string, cv: Cv, letter?: string): Person {
  return new FilePerson(path, JSON.parse(readFileSync(path, 'utf8')) as ProfileFile, cv, letter)
}

/** A person kept in memory only (tests, the eval). */
export function personInMemory(file: ProfileFile, cv: Cv = { bytes: Buffer.from('%PDF-1.4'), fileName: 'cv.pdf' }): Person {
  return new FilePerson(null, file, cv)
}

/* ---------------------------------------------------------------- values */

/**
 * Facts a CV normally gives that the applicant may also simply say ("yes, I
 * have a bachelor's"). Kept in the answer bank under the field, which the
 * resolver reads when the CV doesn't say.
 */
export const STATED_OVER_CV: ReadonlySet<string> = new Set(['has_bachelors', 'highest_education'])

export function isEditable(field: CanonicalField): boolean {
  if (field.sensitivity === 'consent' || field.sensitivity === 'eeo' || field.block) return false
  if (field.column) return true
  return field.source === 'answer_bank' || STATED_OVER_CV.has(field.key)
}

type Parsed = { ok: true; value: unknown } | { ok: false; message: string }

/** Check and convert a value for a profile field. */
export function parseColumnValue(column: string, raw: unknown): Parsed {
  const text = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw)
  switch (column) {
    case 'date_of_birth':
    case 'earliest_start_date':
      if (!text) return { ok: true, value: null }
      return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) ? { ok: true, value: text } : { ok: false, message: 'Use a date like 2027-03-01.' }
    case 'notice_period_days': {
      if (!text) return { ok: true, value: null }
      const days = Number(text.replace(/\s*days?$/i, ''))
      return Number.isInteger(days) && days >= 0 && days < 1000 ? { ok: true, value: days } : { ok: false, message: 'Notice period is a number of days.' }
    }
    case 'desired_salary': {
      if (!text) return { ok: true, value: null }
      const amount = Number(text.replace(/[^\d.]/g, ''))
      return Number.isFinite(amount) && amount > 0 ? { ok: true, value: amount } : { ok: false, message: 'Salary is a number.' }
    }
    case 'requires_sponsorship':
      if (raw === null || text === '') return { ok: true, value: null }
      if (typeof raw === 'boolean') return { ok: true, value: raw }
      if (/^(yes|true)$/i.test(text)) return { ok: true, value: true }
      if (/^(no|false)$/i.test(text)) return { ok: true, value: false }
      return { ok: false, message: 'Answer yes or no.' }
    case 'country': {
      if (!text) return { ok: true, value: '' }
      const code = /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : regionInText(text)
      return code && code !== 'EU' ? { ok: true, value: code } : { ok: false, message: 'Name a country.' }
    }
    case 'citizenship': {
      const parts = (Array.isArray(raw) ? raw.map(String) : text.split(/[,;]/)).map((part) => part.trim()).filter(Boolean)
      const codes = parts.map((part) => (/^[A-Za-z]{2}$/.test(part) ? part.toUpperCase() : regionInText(part)))
      return codes.every((code): code is string => Boolean(code) && code !== 'EU')
        ? { ok: true, value: [...new Set(codes)] }
        : { ok: false, message: 'List countries, e.g. "Kenya" or "KE, GB".' }
    }
    default:
      return { ok: true, value: text.slice(0, 1000) }
  }
}

export type SaveResult = { ok: true } | { ok: false; error: string; message: string }

/** Keep an answer in their answer bank, as theirs. */
export function bankAnswer(person: Person, fingerprint: string, answer: string, meta: Partial<AnswerMeta> = {}): void {
  person.update((file) => {
    const custom = { ...(file.profile.custom_answers ?? {}) }
    const answers = { ...(file.profile.answer_meta ?? {}) }
    if (answer.trim()) {
      custom[fingerprint] = answer.trim().slice(0, 5000)
      answers[fingerprint] = { source: 'user', fieldKey: null, jobId: null, reviewState: null, ...meta }
    } else {
      delete custom[fingerprint]
      delete answers[fingerprint]
    }
    file.profile = { ...file.profile, custom_answers: custom, answer_meta: answers }
  })
}

/** Save one field's value: a profile field, or the field's answer-bank entry. */
export function saveFieldValue(person: Person, key: string, value: unknown, currency?: unknown): SaveResult {
  const field = fieldByKey(key)
  if (!field) return { ok: false, error: 'unknown_field', message: `There is no field called ${key}.` }
  if (!isEditable(field)) {
    return { ok: false, error: 'read_only', message: field.block || field.source === 'resume' ? 'This comes from their CV: change it there.' : 'This field is not saved from the chat.' }
  }
  if (field.column) {
    const parsed = parseColumnValue(field.column, value)
    if (!parsed.ok) return { ok: false, error: 'invalid_value', message: parsed.message }
    try {
      person.update((file) => {
        const profile: Record<string, unknown> = { ...file.profile, [field.column!]: parsed.value }
        if (field.column === 'desired_salary' && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) profile.desired_salary_currency = currency
        file.profile = profile as ProfileFile['profile']
      })
    } catch (error) {
      return { ok: false, error: 'value_save_failed', message: (error as Error).message }
    }
    return { ok: true }
  }
  const answer = typeof value === 'string' ? value.trim() : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : ''
  try {
    bankAnswer(person, fieldFingerprint(field.key), answer, { fieldKey: field.key })
  } catch (error) {
    return { ok: false, error: 'value_save_failed', message: (error as Error).message }
  }
  return { ok: true }
}

const triState = (value: unknown): boolean | null => (value === true ? true : value === false ? false : null)

/**
 * One country's work authorization. `region` is a two-letter code, EU, or a
 * country name. A half they didn't state is kept as it was on file: "I'd
 * need sponsorship there" never wipes whether they may work there.
 */
export function saveWorkAuthorization(
  person: Person,
  row: { region: string; authorized: unknown; needsSponsorship: unknown; openToContractorEor?: unknown },
): SaveResult {
  const raw = row.region.trim()
  const region = /^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : (regionInText(raw) ?? '')
  if (!/^[A-Z]{2}$/.test(region)) return { ok: false, error: 'invalid_region', message: 'Name a country, or use a two-letter code, or EU.' }
  try {
    person.update((file) => {
      const rows: WorkAuthorization[] = [...(file.profile.work_authorizations ?? [])]
      const at = rows.findIndex((entry) => String(entry.region).toUpperCase() === region)
      const held = at >= 0 ? rows[at] : null
      const next: WorkAuthorization = {
        region,
        authorized: triState(row.authorized) ?? held?.authorized ?? null,
        needs_sponsorship: triState(row.needsSponsorship) ?? held?.needs_sponsorship ?? null,
        open_to_contractor_eor: triState(row.openToContractorEor) ?? held?.open_to_contractor_eor ?? null,
      }
      if (at >= 0) rows[at] = next
      else rows.push(next)
      file.profile = { ...file.profile, work_authorizations: rows }
    })
  } catch (error) {
    return { ok: false, error: 'work_auth_save_failed', message: (error as Error).message }
  }
  return { ok: true }
}
