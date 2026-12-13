import { describe, expect, it } from 'vitest'
import { routesOf, startsASend } from './toolNames.js'

describe('routesOf', () => {
  it('reads what a call does from its arguments', () => {
    expect(routesOf('applications', {})).toEqual(['applications.list'])
    expect(routesOf('applications', { application_id: 'a1' })).toEqual(['applications.get'])
    expect(routesOf('find_jobs', {})).toEqual(['find_jobs.matches'])
    expect(routesOf('find_jobs', { company: 'Northwind' })).toEqual(['find_jobs.lookup'])
    expect(routesOf('apply', { job_id: 'job-1' })).toEqual(['apply.job'])
    expect(routesOf('apply', { url: 'https://jobs.lever.co/northwind/1' })).toEqual(['apply.job'])
    expect(routesOf('apply', { application_id: 'a1' })).toEqual(['apply.send'])
    expect(routesOf('apply', { application_id: 'a1', action: 'skip' })).toEqual(['apply.skip'])
    expect(routesOf('apply', { action: 'skip', job_id: 'job-1' })).toEqual(['apply.unclear'])
    expect(routesOf('answer_questions', { reply: 'two weeks', keys: ['k'] })).toEqual(['answer_questions.words'])
    expect(routesOf('answer_questions', { application_id: 'a1', answers: [] })).toEqual(['answer_questions.by_id'])
  })

  it('splits a search change into settings and targeting; remote only is both', () => {
    expect(routesOf('update_search', { add_avoided_keywords: ['crypto'] })).toEqual(['update_search.settings'])
    expect(routesOf('update_search', { add_target_roles: ['Frontend Engineer'] })).toEqual(['update_search.targeting'])
    expect(routesOf('update_search', { remote_only: true })).toEqual(['update_search.settings', 'update_search.targeting'])
    expect(routesOf('update_search', { add_locations: [] })).toEqual(['update_search.nothing'])
  })

  it('does two things when asked two', () => {
    expect(routesOf('remember', { facts: [{ key: 'notice_period', value: '14' }], topic: 't', note: 'n' })).toEqual(['remember.facts', 'remember.note'])
    expect(routesOf('recall', { topic: 't', query: 'q' })).toEqual(['recall.note', 'recall.search'])
  })

  it('knows a send', () => {
    expect(startsASend('apply', { job_id: 'job-1' })).toBe(true)
    expect(startsASend('apply', { application_id: 'a1' })).toBe(true)
    expect(startsASend('apply', { application_id: 'a1', action: 'skip' })).toBe(false)
    expect(startsASend('applications', {})).toBe(false)
  })
})
