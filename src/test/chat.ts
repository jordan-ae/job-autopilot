import type { ProfileFile } from '../applicant.js'
import { newAttempt, type Attempt } from '../attempt.js'
import { personInMemory, type Person } from '../chat/person.js'
import { MemoryStore } from '../store/memory.js'
import type { ApplyQuestion } from '../types.js'

/** A made-up applicant for the chat's tests. */
export function testProfile(): ProfileFile {
  return {
    id: 'sam',
    profile: { full_name: 'Sam Rivera', email: 'sam@example.com', location: 'Nairobi, Kenya', country: 'KE', citizenship: ['KE'] },
    resume: {
      summary: 'Frontend engineer who builds payment flows.',
      skills: 'React, TypeScript, GraphQL',
      languages: ['English'],
      experience: [{ company: 'Example Pay', jobTitle: 'Frontend Engineer', startDate: '2021-03', endDate: '', bullets: ['Built the checkout in React.'] }],
      education: [],
    },
    settings: { timezone: 'Africa/Nairobi', dailyTarget: 5, excludedKeywords: ['crypto'] },
    targeting: [{ id: 'main', name: 'Main', targetTitles: ['Frontend Engineer'], seniority: 'senior' }],
  }
}

export function testPerson(change?: (file: ProfileFile) => void): Person {
  const file = testProfile()
  change?.(file)
  return personInMemory(file)
}

export const question = (id: string, label: string, extra: Partial<ApplyQuestion> = {}): ApplyQuestion => ({ id, label, type: 'text', required: true, answer: null, ...extra })

/** An application waiting on the applicant's answers, with its posting. */
export async function waiting(store: MemoryStore, input: { id: string; company: string; role: string; questions: ApplyQuestion[]; userId?: string }): Promise<Attempt> {
  const jobId = `job-${input.id}`
  await store.savePosting({ id: jobId, company: input.company, role: input.role, location: 'Remote', apply_url: `https://jobs.example.com/${input.id}`, source_id: null, ats: '', ats_job_id: '', description: '', found_on: null, active: true })
  const attempt: Attempt = {
    ...newAttempt({ id: input.id, userId: input.userId ?? 'sam', jobId, targetUrl: `https://jobs.example.com/${input.id}`, tailoredDocumentId: 'doc', questions: input.questions }),
    status: 'needs_input',
    pending_questions: input.questions.filter((entry) => entry.required && entry.answer == null),
  }
  await store.createAttempt(attempt)
  return attempt
}
