import type { FormField } from 'ats-form-fill'
import { describe, expect, it, vi } from 'vitest'
import type { JevQuestion } from '../ai/decide.js'
import type { ApplicationProfile, ApplyContext } from '../types.js'
import type { AgentDeps, ClassificationCache } from './agent.js'
import { answerForm } from './answerForm.js'

/**
 * The write step on a live form: which questions go to the agent, and what
 * of its drafts is kept. The model calls are fakes.
 */

const PROFILE: ApplicationProfile = {
  client_key: 'u',
  full_name: 'Budi Santoso',
  email: 'budi@example.com',
  phone: '+62 812 3456 7890',
  location: 'Jakarta, Indonesia',
  linkedin_url: '',
  portfolio_url: '',
  github_url: '',
  work_authorization: '',
  requires_sponsorship: null,
  notice_period_days: null,
  desired_salary: null,
  desired_salary_currency: 'USD',
  earliest_start_date: null,
  custom_answers: {},
  eeo: {},
  country: 'ID',
}

const CTX: ApplyContext = {
  job: { id: 'job-1', company: 'Acme', role: 'Frontend Engineer', location: 'Remote', apply_url: '', source_id: null, ats: 'greenhouse', ats_job_id: 'acme:1' },
  profile: PROFILE,
  resumePdf: Buffer.from('%PDF-1.4'),
  coverLetterText: '',
  resumeFileName: 'cv.pdf',
  resume: {
    summary: 'Frontend engineer, 6 years in React and TypeScript.',
    skills: 'React, TypeScript, design systems',
    languages: [],
    experience: [{ company: 'Tokopedia', jobTitle: 'Senior Frontend Engineer', startDate: '2020-01', endDate: 'Present', bullets: ['Built the design system'] }],
    education: [],
  },
}

const field = (key: string, label: string, kind: FormField['kind'] = 'text'): FormField => ({
  selector: `#${key}`,
  key,
  kind,
  inputType: kind === 'text' ? 'text' : '',
  label,
  description: '',
  section: '',
  required: true,
  options: [],
  maxLength: null,
  accept: '',
})

const cache: ClassificationCache = { get: async () => new Map(), put: async () => {} }

/** Jev places nothing and says every question needs prose; the drafter answers per label. */
function agentDeps(drafts: Record<string, string>) {
  const decide = vi.fn(async (_state: unknown, questions: Record<string, JevQuestion>) => {
    const first = Object.values(questions)[0]
    const answers =
      first.type === 'choice'
        ? Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'choice', choice: 'none', confidence: 0.99, probabilities: {} }]))
        : Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.95 }]))
    return { ok: true, answers, usage: { inputTokens: 100, outputTokens: 1, costUsd: 0.00004, latencyMs: 80, model: 'jev' } }
  }) as unknown as AgentDeps['decide']
  const draft = vi.fn(async (args: { question: string }) => ({ answer: drafts[args.question] ?? 'A plain answer.', usage: { promptTokens: 100, completionTokens: 10 } }))
  return { deps: { decide, draft, jevEnabled: true, draftEnabled: true } as Partial<AgentDeps>, draft }
}

describe('answerForm', () => {
  const yesNo = field('ds', 'Are you experienced with design systems or component libraries?')
  const notALead = field('cl', 'Have you worked with component libraries at scale?')
  const essay = field('why', 'What draws you to this role?', 'textarea')

  it('fits a draft to a yes/no question, and keeps it as fitted', async () => {
    const { deps } = agentDeps({
      [yesNo.label]: 'Yes, design systems and component libraries have come up again and again in my work at Tokopedia.',
      [notALead.label]: 'Component libraries have come up again and again in my work at Tokopedia, mostly in React.',
      [essay.label]: 'I have built a design system used by forty teams at Tokopedia.',
    })
    const written = await answerForm([yesNo, notALead, essay], { ctx: CTX, ats: 'greenhouse', existing: [], cache, deps })
    const byId = Object.fromEntries(written.questions.map((question) => [question.id, question.answer]))
    expect(byId.ds).toBe('Yes')
    // A paragraph that opens with neither yes nor no can't answer it: asked.
    expect(byId.cl).toBeUndefined()
    expect(byId.why).toBe('I have built a design system used by forty teams at Tokopedia.')
    // What is kept as the agent's answer is what goes into the form.
    expect(written.agentAnswers.map((answer) => [answer.questionId, answer.answer])).toEqual([
      ['ds', 'Yes'],
      ['why', 'I have built a design system used by forty teams at Tokopedia.'],
    ])
    expect(written.record?.answers.map((answer) => answer.questionId)).toEqual(['ds', 'why'])
  })

  it('gives each question to the agent once per attempt', async () => {
    const { deps, draft } = agentDeps({})
    const first = await answerForm([notALead, essay], { ctx: CTX, ats: 'greenhouse', existing: [], cache, deps })
    expect(first.tried.sort()).toEqual(['cl', 'why'])
    const calls = draft.mock.calls.length
    // The next run: nothing new to put to the agent.
    const again = await answerForm([notALead, essay], { ctx: CTX, ats: 'greenhouse', existing: [], cache, deps, tried: first.tried })
    expect(draft.mock.calls.length).toBe(calls)
    expect(again.tried.sort()).toEqual(['cl', 'why'])
  })
})
