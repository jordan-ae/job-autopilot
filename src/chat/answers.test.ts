import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../store/memory.js'
import { question, testPerson, waiting } from '../test/chat.js'
import { answerInWords, vetLearned, type WordsModel } from './answers.js'
import { groupOpenQuestions, openQuestions } from './openQuestions.js'

/** Companies, people and answers here are made up. */

describe('groupOpenQuestions', () => {
  it('asks a question once across forms, keeps company questions apart, and leaves form-only ones out', () => {
    const groups = groupOpenQuestions([
      { id: 'a1', company: 'Northwind', role: 'Frontend Engineer', pending: [question('q1', 'What is your notice period?'), question('q2', 'Why do you want to join Northwind?'), question('q3', 'Upload a portfolio', { type: 'file' })] },
      { id: 'a2', company: 'Globex', role: 'UI Engineer', pending: [question('x1', 'What is your notice period?'), question('x2', 'Why Globex?')] },
    ])
    const all = groups.flatMap((group) => group.questions)
    const notice = all.find((entry) => /notice/.test(entry.label))!
    expect(notice.asks.map((ask) => ask.attemptId)).toEqual(['a1', 'a2'])
    expect(notice.perCompany).toBe(false)
    expect(all.filter((entry) => entry.perCompany).map((entry) => entry.asks[0].company)).toEqual(['Northwind', 'Globex'])
    expect(all.some((entry) => /portfolio/i.test(entry.label))).toBe(false)
  })
})

describe('vetLearned', () => {
  it('keeps known keys with values, a salary only with their figure, and countries they named', () => {
    const vetted = vetLearned(
      {
        facts: [
          { key: 'notice_period', value: '14' },
          { key: 'notice_period', value: '30' },
          { key: 'desired_salary', value: '95000', currency: 'usd' },
          { key: 'favourite_colour', value: 'green' },
        ],
        workAuth: [
          { country: 'Germany', authorized: true, needsSponsorship: false },
          { country: 'Canada', authorized: true, needsSponsorship: false },
        ],
      },
      'Two weeks notice, and I can work in Germany without a visa.',
      [{ question: 'What is your notice period?' }],
    )
    expect(vetted.facts).toEqual([{ key: 'notice_period', value: '14', currency: null }])
    expect(vetted.workAuth).toEqual([{ country: 'DE', authorized: true, needsSponsorship: false }])
  })
})

describe('answerInWords', () => {
  async function setup() {
    const store = new MemoryStore()
    const person = testPerson()
    await waiting(store, { id: 'a1', company: 'Northwind', role: 'Frontend Engineer', questions: [question('q1', 'How many days is your notice period?'), question('q2', 'Expected salary (in EUR)?')] })
    await waiting(store, { id: 'a2', company: 'Globex', role: 'UI Engineer', questions: [question('x1', 'How many days is your notice period?')] })
    const open = (await openQuestions(store, 'sam')).flatMap((group) => group.questions)
    return { store, person, open }
  }

  it('fills every form that asks, moves finished applications on, and remembers what lasts', async () => {
    const { store, person, open } = await setup()
    const notice = open.find((entry) => /notice/.test(entry.label))!
    const model: WordsModel = {
      refine: async (_reply, items) => Object.fromEntries(items.map((item) => [item.ref, '14'])),
      learn: async () => ({ facts: [{ key: 'notice_period', value: '14' }], workAuth: [] }),
    }
    const result = await answerInWords({ keys: [notice.key], reply: '14 days' }, { store, person, model })
    expect(result.ok).toBe(true)
    expect(result.filled.map((entry) => entry.company)).toEqual(['Northwind', 'Globex'])
    expect(result.applications).toEqual([
      { id: 'a1', company: 'Northwind', role: 'Frontend Engineer', left: 1, movedOn: false },
      { id: 'a2', company: 'Globex', role: 'UI Engineer', left: 0, movedOn: true },
    ])
    expect((await store.getAttempt('a2'))?.status).toBe('ready')
    expect(result.remembered.length).toBe(1)
  })

  it('never keeps a figure they did not give, or one in another currency than the form asks', async () => {
    const { store, person, open } = await setup()
    const salary = open.find((entry) => /salary/i.test(entry.label))!
    const invented: WordsModel = { refine: async (_reply, items) => Object.fromEntries(items.map((item) => [item.ref, '85000'])) }
    let result = await answerInWords({ keys: [salary.key], reply: 'something fair' }, { store, person, model: invented })
    expect(result.filled).toEqual([])
    expect(result.notCovered[0].why).toMatch(/figure you didn't give/)
    const dollars: WordsModel = { refine: async (_reply, items) => Object.fromEntries(items.map((item) => [item.ref, '90000 USD'])) }
    result = await answerInWords({ keys: [salary.key], reply: '90000 USD' }, { store, person, model: dollars })
    expect(result.notCovered[0].why).toMatch(/another currency/)
    expect((await store.getAttempt('a1'))?.status).toBe('needs_input')
  })

  it('says so when the questions are gone', async () => {
    const { store, person } = await setup()
    const result = await answerInWords({ keys: ['nope'], reply: 'yes' }, { store, person, model: { refine: async () => ({}) } })
    expect(result.error).toMatch(/open any more/)
  })
})

describe('store: answering and settling', () => {
  it('takes answers only while an application waits on them', async () => {
    const store = new MemoryStore()
    await waiting(store, { id: 'a1', company: 'Northwind', role: 'Engineer', questions: [question('q1', 'Notice?'), question('q2', 'Start date?')] })
    const first = await store.answerAttempt('a1', [{ id: 'q1', answer: '14' }])
    expect(first?.left).toBe(1)
    expect(first?.attempt.status).toBe('needs_input')
    const second = await store.answerAttempt('a1', [{ id: 'q2', answer: 'March' }])
    expect(second?.left).toBe(0)
    expect(second?.attempt.status).toBe('ready')
    expect(await store.answerAttempt('a1', [{ id: 'q1', answer: '30' }])).toBeNull()
  })

  it('skips or marks filed by the applicant, never after a submit was pressed', async () => {
    const store = new MemoryStore()
    await waiting(store, { id: 'a1', company: 'Northwind', role: 'Engineer', questions: [question('q1', 'Notice?')] })
    await waiting(store, { id: 'a2', company: 'Globex', role: 'Engineer', questions: [question('q1', 'Notice?')] })
    expect((await store.settleAttempt('a1', 'skipped'))?.status).toBe('abandoned')
    const filed = await store.settleAttempt('a2', 'filed')
    expect(filed?.status).toBe('submitted')
    expect(filed?.origin).toBe('user')
    expect(await store.settleAttempt('a2', 'skipped')).toBeNull()
  })
})
