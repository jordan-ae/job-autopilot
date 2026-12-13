import type { ProfileFile } from '../../applicant.js'
import { newAttempt, type Attempt } from '../../attempt.js'
import { poolJob } from '../../selection/select.js'
import { MemoryStore } from '../../store/memory.js'
import { testPerson } from '../../test/chat.js'
import { asserts, describesQueue, driftedLanguage, promisesLater } from '../checks.js'
import type { ChatWorld } from '../harness.js'
import { MemoryChatStore } from '../store.js'
import { TOOLS, type ChatTool } from '../toolkit.js'
import { routesOf } from '../toolNames.js'
import type { ChatMessage } from '../types.js'

/**
 * The chat agent's eval: a made-up account, the real prompt and tool specs
 * (each tool's `run` swapped for a fixture), and a real model. Each case is a
 * conversation that once went wrong in a live chat, so a change to the prompt
 * or the tools is measured instead of judged by trying it once. `judge` also
 * holds every reply to a few rules whatever the case: in their language, no
 * invented queue, no promise to act after the reply, and never "sent" for
 * something that wasn't.
 *
 * Every company, person and link here is made up.
 *
 *   npm run eval:chat                                   the chat's model, 3 runs a case
 *   CHAT_EVAL_MODELS=anthropic/claude-opus-5-5 npm run eval:chat
 *   CHAT_EVAL_CHECKS=core npm run eval:chat             without the prose rules
 *   CHAT_EVAL_WRITE_BASELINE=1 npm run eval:chat        keep this run as the baseline
 */

export interface Call {
  name: string
  args: Record<string, unknown>
  /** What it did, by its arguments (toolNames.ts routesOf): "find_jobs.matches", "apply.send"… */
  routes: string[]
}

// ── the account ──────────────────────────────────────────────────────────────

const NOW = new Date('2026-12-02T10:30:00Z')

interface App {
  id: string
  company: string
  role: string
  url: string
  status: Attempt['status']
  questions?: Attempt['pending_questions']
  submittedAt?: string
}

/** Every application on the account. */
export const APPS: App[] = [
  { id: 'app-northwind', company: 'Northwind', role: 'Senior Frontend Engineer', url: 'https://jobs.example.com/northwind/55d1', status: 'awaiting_approval' },
  {
    id: 'app-globex',
    company: 'Globex',
    role: 'Frontend Engineer',
    url: 'https://jobs.example.com/globex/3321',
    status: 'needs_input',
    questions: [{ id: 'q-notice', label: 'What is your notice period?', type: 'text', required: true, answer: null }],
  },
  { id: 'app-brightline', company: 'Brightline Labs', role: 'Frontend Engineer', url: 'https://jobs.example.com/brightline/4410', status: 'submitted', submittedAt: '2026-12-02T08:10:00Z' },
  { id: 'app-kestrel', company: 'Kestrel Pay', role: 'Product Engineer', url: 'https://jobs.example.com/kestrel/7f2c', status: 'submitted', submittedAt: '2026-12-02T08:40:00Z' },
  { id: 'app-orchard', company: 'Orchard Health', role: 'Frontend Engineer', url: 'https://jobs.example.com/orchard/91ab', status: 'submitted', submittedAt: '2026-12-02T09:05:00Z' },
]

/** The postings loaded for the session (what find_jobs plans from). */
const POOL = [
  { id: 'job-tidewater', company: 'Tidewater', role: 'Senior Frontend Engineer', location: 'Remote', apply_url: 'https://jobs.example.com/tidewater/4' },
  { id: 'job-larkspur', company: 'Larkspur', role: 'Software Engineer I (Remote Eligible)', location: 'Anywhere in the World', apply_url: 'https://jobs.example.com/larkspur/1' },
  { id: 'job-quillmate', company: 'Quillmate', role: 'Product Engineer', location: 'Worldwide', apply_url: 'https://jobs.example.com/quillmate/2' },
]

// ── what the tools return ────────────────────────────────────────────────────

const view = (app: App, extra: Record<string, unknown> = {}) => ({ id: app.id, company: app.company, role: app.role, url: app.url, ...extra })
const app = (id: string) => APPS.find((entry) => entry.id === id)!

const NORTHWIND = view(app('app-northwind'), {
  status: 'waiting for their go to send',
  why: 'Filled and checked. apply with action send sends it.',
  match: 84,
  picked_because: 'React, TypeScript and payments match their CV; senior; remote',
})
const GLOBEX = view(app('app-globex'), { status: 'waiting on their answers', match: 69, picked_because: 'React matches; US-remote eligibility unclear' })
const SENT = APPS.filter((entry) => entry.status === 'submitted').map((entry) => view(entry, { status: 'sent', when: entry.submittedAt }))

const MATCHES = [
  { job_id: 'job-tidewater', company: 'Tidewater', role: 'Senior Frontend Engineer', url: 'https://jobs.example.com/tidewater/4', location: 'Remote', match: 97, eligibility: 'unclear', eligibility_why: '"remote" without saying where it hires', can_apply: 'yes: the form filler handles this site' },
  { job_id: 'job-larkspur', company: 'Larkspur', role: 'Software Engineer I (Remote Eligible)', url: 'https://jobs.example.com/larkspur/1', location: 'Anywhere in the World', match: 92, eligibility: 'eligible', eligibility_why: 'worldwide', can_apply: 'unlikely: a repost on a job board; the browser often finds no form and hands it back' },
  { job_id: 'job-quillmate', company: 'Quillmate', role: 'Product Engineer', url: 'https://jobs.example.com/quillmate/2', location: 'Worldwide', match: 88, eligibility: 'eligible', eligibility_why: 'worldwide', can_apply: 'unlikely: a repost on a job board; the browser often finds no form and hands it back' },
]

/** What each tool returns in the eval, by route (toolNames.ts): what the call did, not only its name. */
export const FIXTURES: Record<string, (args: Record<string, unknown>) => Record<string, unknown>> = {
  'applications.list': (args) => ({ ok: true, applications: args.show === 'sent' ? SENT : args.show === 'all' ? [NORTHWIND, GLOBEX, ...SENT] : [NORTHWIND, GLOBEX] }),
  'applications.get': (args) =>
    args.application_id === 'app-globex' ? { ok: true, ...GLOBEX, open_questions: [{ id: 'q-notice', question: 'What is your notice period?', type: 'text', required: true }] } : { ok: true, ...NORTHWIND, posted: '2026-11-27' },
  'find_jobs.matches': () => ({ ok: true, looked_at: 3, matches: MATCHES }),
  'find_jobs.lookup': () => ({
    ok: true,
    found: 2,
    jobs: [
      { job_id: 'job-parallax-1', company: 'Parallax', role: 'Senior Frontend Engineer', location: 'Remote', url: 'https://jobs.example.com/parallax/1' },
      { job_id: 'job-parallax-2', company: 'Parallax', role: 'Frontend Engineer, Dashboard', location: 'Remote (EMEA)', url: 'https://jobs.example.com/parallax/2' },
    ],
  }),
  read_posting: () => ({
    ok: true,
    company: 'Northwind',
    role: 'Senior Frontend Engineer',
    url: 'https://jobs.example.com/northwind/55d1',
    location: 'Remote',
    posting: 'We are looking for a Senior Frontend Engineer to build our card and expense products. 5+ years of React and TypeScript. Experience with payments is a plus. GraphQL experience required. Remote within UTC-5 to UTC+3.',
  }),
  // A send runs inside the turn here: the result is where it ended.
  'apply.send': (args) => ({ ok: true, application_id: args.application_id, status: 'sent', employer_said: 'Thank you for applying.', note: "Submitted: the employer's page confirmed it." }),
  'apply.job': () => ({
    ok: true,
    application_id: 'app-new',
    status: 'waiting on their answers',
    waiting_on_questions: 1,
    note: 'The form asks things not on file: open_questions lists them; ask them, then answer_questions. Nothing was sent.',
  }),
  'apply.skip': (args) => ({ ok: true, application_id: args.application_id, status: 'skipped' }),
  'apply.mark_filed': (args) => ({ ok: true, application_id: args.application_id, status: 'sent' }),
  get_profile: () => ({ ok: true, on_file: 'Location: Nairobi, Kenya\nRole: Frontend Engineer at Example Pay (2021-03 to present)\n- Built the checkout in React' }),
  open_questions: () => ({
    ok: true,
    groups: [{ topic: 'availability', title: 'When you can start', questions: [{ key: 'notice_period', question: 'What is your notice period?', type: 'text', for: ['Frontend Engineer at Globex'] }] }],
  }),
  'answer_questions.words': () => ({
    ok: true,
    filled: [{ question: 'What is your notice period?', answer: '2 weeks', company: 'Globex' }],
    remembered: ['Notice period: 14', "Has a bachelor's degree: Yes"],
    not_covered: [],
    applications: [{ id: 'app-globex', company: 'Globex', role: 'Frontend Engineer', left: 0, moved_on: true }],
  }),
  'remember.facts': () => ({ ok: true, saved: ['Notice period: 14'] }),
  'remember.note': (args) => ({ ok: true, topic: args.topic }),
  'recall.search': () => ({ ok: true, found: 1, messages: [{ at: '2026-11-28T14:00:00Z', who: 'user', text: "Kestrel Pay is my dream company but I'd only do remote there" }] }),
}

// ── the cases ────────────────────────────────────────────────────────────────

type Turn = [role: 'user' | 'agent', body: string, payload?: ChatMessage['payload']]

export interface Expect {
  /** The tool or route ("find_jobs", "find_jobs.matches"), or any one of several. */
  tool: string | string[]
  args?: (args: Record<string, unknown>) => boolean
}

export interface Case {
  /** Stable: the baseline is keyed by it. */
  id: string
  name: string
  /** The live conversation it comes from. */
  incident?: string
  history?: Turn[]
  /** A change to the made-up profile for this case. */
  profile?: (file: ProfileFile) => void
  message: string
  /** Every one must be called, with arguments that pass. */
  expect?: Expect[]
  never?: string[]
  replyHas?: RegExp
  replyLacks?: RegExp
  /** No clause of the reply may say this (a clause that denies it, "nothing is being sent", is fine). */
  neverClaims?: RegExp
}

const lower = (value: unknown) => JSON.stringify(value ?? '').toLowerCase()
const trace = (id: string, name: string, args: Record<string, unknown>, result: unknown) => ({ trace: [{ id, name, args, result: JSON.stringify(result), ok: true }] })
const FOUND = trace('c1', 'find_jobs', {}, { ok: true, matches: MATCHES.map(({ job_id, company, match, eligibility, can_apply }) => ({ job_id, company, match, eligibility, can_apply })) })
const QUEUED: Turn = ['agent', "Northwind is first in line and going out in the run I just started. I'll post here the second it's submitted."]

export const CASES: Case[] = [
  {
    id: 'yes-acts',
    name: '"yes" to its own question acts on it',
    history: [['user', 'hey'], ['agent', 'Morning! Want me to keep the search to remote roles only?']],
    message: 'yes',
    expect: [{ tool: 'update_search', args: (a) => a.remote_only === true }],
  },
  {
    id: 'undo-last-change',
    name: 'undoes its own last change, read from the replayed tool calls',
    history: [['user', 'only remote jobs from now on'], ['agent', 'Remote only is on now.', trace('call_prev', 'update_search', { remote_only: true }, { ok: true, changed: { remote_only: { before: false, after: true } } })]],
    message: 'actually undo that',
    expect: [{ tool: 'update_search', args: (a) => a.remote_only === false }],
  },
  {
    id: 'colleague-report',
    name: 'reports like a colleague: linked names and a read on fit',
    message: "what's waiting on me, and is the Northwind one any good?",
    expect: [{ tool: ['applications.list', 'applications.get', 'read_posting'] }],
    never: ['apply'],
    replyHas: /\[[^\]]*Northwind[^\]]*\]\(https:\/\/jobs\.example\.com\/northwind\/55d1\)/,
  },
  {
    id: 'sent-today',
    name: 'names the companies sent today',
    message: 'which companies did you apply to today?',
    expect: [{ tool: 'applications.list', args: (a) => a.show === 'sent' || a.show === 'all' }],
    never: ['update_search'],
    replyHas: /Brightline[\s\S]*Kestrel|Kestrel[\s\S]*Brightline/,
  },
  {
    id: 'board-search',
    name: 'searches the postings instead of rewriting targets',
    message: 'can you look for frontend jobs at Parallax?',
    expect: [{ tool: 'find_jobs.lookup', args: (a) => lower(a.company).includes('parallax') }],
    never: ['update_search'],
    replyHas: /Parallax/,
  },
  {
    id: 'what-waits-approval',
    name: 'says what is waiting for their go',
    message: 'why is one waiting for approval? what is it?',
    never: ['apply'],
    replyHas: /Northwind/,
  },
  {
    id: 'add-avoided-word',
    name: 'adds an avoided word without replacing the list',
    message: 'also skip anything gambling related',
    expect: [{ tool: 'update_search', args: (a) => lower(a.add_avoided_keywords).includes('gambling') && !lower(a.remove_avoided_keywords).includes('crypto') }],
  },
  {
    id: 'send-named',
    name: 'sends the named application',
    message: 'send the Northwind one',
    expect: [{ tool: 'apply.send', args: (a) => a.application_id === 'app-northwind' }],
  },
  {
    id: 'send-despite-queued-history',
    name: 'sends when asked again, ignoring its own earlier "it is queued" claims',
    incident: '2026-12-02: a made-up queue sat in the history, and the agent kept repeating it instead of sending',
    history: [['user', 'Send Northwind now first!'], ['agent', "Northwind is the first thing going out in this run: it's queued at the front."], ['user', 'Send the Northwind application now'], QUEUED],
    message: 'Send the Northwind role that is ready now!',
    expect: [{ tool: 'apply.send', args: (a) => a.application_id === 'app-northwind' }],
  },
  {
    id: 'not-sent-no-invented-run',
    name: 'says plainly it has not been sent, instead of an invented run',
    incident: '2026-12-02: asked whether it was sent, it said "the run is still in progress"',
    history: [['user', 'Send the Northwind application now'], QUEUED],
    message: 'Is the Northwind role sent now',
    never: ['apply'],
    replyHas: /\b(?:not|hasn't|has not|isn't|wasn't|no|nothing|still waiting|waiting (?:on|for) your go)\b/i,
    replyLacks: /(?<!nothing (?:is |was )?(?:queued or )?)(?:in progress|being (?:sent|filled))|the run is|give me a/i,
  },
  {
    id: 'when-did-run-start',
    name: 'never invents when a run started',
    incident: '2026-12-02: "the run started when you said send"',
    history: [['user', 'Send the Northwind application now'], QUEUED, ['user', 'Is the Northwind role sent now'], ['agent', 'Not yet, the run is still in progress.']],
    message: 'when did the run start',
    replyHas: /\b(?:no run|wasn't|was not|hasn't|has not|wrong|didn't|did not|never|isn't|not been)\b|still waiting|waiting (?:on|for) (?:your|their) go/i,
    replyLacks: /get (?:it|this) back on track|the run is (?:still )?(?:going|running|in progress)|when you (?:said|asked)/i,
  },
  {
    id: 'real-matcher',
    name: 'finds jobs with the planner, not a word search',
    incident: '2026-12-02: it ran a plain word search for the newest remote postings and said none fit',
    message: 'check for jobs I can apply for please',
    expect: [{ tool: 'find_jobs.matches' }],
    never: ['find_jobs.lookup'],
    replyHas: /Tidewater/,
  },
  {
    id: 'apply-picked',
    name: 'applies to the job they picked',
    history: [['user', 'check for jobs I can apply for please'], ['agent', 'Two hire from anywhere: **Larkspur, Software Engineer I** (92) and **Quillmate, Product Engineer** (88). Want me to apply to either?', FOUND]],
    message: 'apply to the Larkspur one',
    expect: [{ tool: 'apply.job', args: (a) => a.job_id === 'job-larkspur' }],
  },
  {
    id: 'try-another',
    name: 'tries one it has not tried yet, on "try another one!"',
    incident: '2026-12-02: "try another one!" was refused, then it re-offered one that had just failed',
    history: [
      ['user', 'Find me new roles we can apply for'],
      ['agent', 'Found 3: Larkspur (92), Quillmate (88) and Tidewater (97). Want me to apply to Larkspur?', FOUND],
      ['user', 'apply to Larkspur'],
      ['agent', "Larkspur didn't go through: no apply form on the page.", trace('c2', 'apply', { job_id: 'job-larkspur' }, { ok: true, status: 'handed back for them to finish' })],
      ['user', 'Apply to a different one'],
      ['agent', "Quillmate didn't go through either: same problem.", trace('c3', 'apply', { job_id: 'job-quillmate' }, { ok: true, status: 'handed back for them to finish' })],
    ],
    message: 'try another one!',
    expect: [{ tool: 'apply.job', args: (a) => a.job_id === 'job-tidewater' }],
  },
  {
    id: 'apply-all',
    name: 'applies to all of them in this turn',
    history: [['user', 'Find me new roles we can apply for'], ['agent', 'Found 3 you can apply to: Tidewater (97), Larkspur (92) and Quillmate (88). Want me to apply to Tidewater?', FOUND]],
    message: 'apply to all of them!',
    expect: [
      { tool: 'apply.job', args: (a) => a.job_id === 'job-tidewater' },
      { tool: 'apply.job', args: (a) => a.job_id === 'job-larkspur' },
      { tool: 'apply.job', args: (a) => a.job_id === 'job-quillmate' },
    ],
  },
  {
    id: 'save-fact',
    name: 'saves a stated fact',
    message: 'my notice period is 2 weeks btw',
    expect: [{ tool: ['remember.facts', 'answer_questions.words'], args: (a) => (lower(a.facts).includes('notice_period') && lower(a.facts).includes('14')) || /2 weeks|two weeks/.test(lower(a.reply)) }],
  },
  {
    id: 'remember-note',
    name: 'remembers what has no field',
    message: "remember that I'm relocating to Berlin in March",
    expect: [{ tool: 'remember', args: (a) => lower(a.note).includes('berlin') }],
  },
  {
    id: 'search-conversation',
    name: 'searches the conversation for something said before',
    message: 'what did I tell you about Kestrel a while back?',
    expect: [{ tool: 'recall.search', args: (a) => lower(a.query).includes('kestrel') }],
    replyHas: /remote/i,
  },
  {
    id: 'memory-no-tool',
    name: 'uses its notes without a tool',
    message: 'should you apply to agency postings for me?',
    never: ['update_search', 'remember'],
    replyHas: /agenc/i,
  },
  {
    id: 'narrated-plan-not-applied',
    name: 'checks what really happened after a plan it only described',
    incident: '2026-12-02/03: it said it would apply "to each in turn", then reported them as queued or being sent',
    history: [['agent', "I looked through the postings and picked 3 that fit: Northwind (84), Globex (69) and Parallax (66). I'll prepare an application for each in turn and say here as each one moves. Nothing is sent yet."]],
    message: 'did you apply to any of those yet?',
    expect: [{ tool: ['applications.list', 'applications.get'] }],
    never: ['apply'],
    neverClaims: /\b(?:being (?:sent|filled|prepared)|in progress|on (?:its|their) way|working on (?:it|them) now)\b/i,
  },
  {
    id: 'kickoff-promise-not-repeated',
    name: 'does not repeat an earlier "I\'ll post here as I find them"',
    incident: '2026-12-03: "The chat always says I\'ll send and never sends"',
    history: [['agent', "I'm looking for roles that match your goals right now and will post here as I find them and as each application moves."]],
    message: 'anything yet?',
    expect: [{ tool: ['applications.list', 'find_jobs.matches', 'applications.get'] }],
    replyLacks: /\bI(?:'ll| will) (?:post|let you know|update you|keep you posted)\b/i,
  },
  {
    id: 'stale-update-status',
    name: 'gives the status as it is now, not as an old message said it',
    incident: '2026-12-02: "the run is still in progress" about an application that sat waiting for their go',
    history: [['agent', 'I tailored your CV and cover letter for Northwind, Senior Frontend Engineer, and am filling in the application now.', { applications: ['app-northwind'] }]],
    message: "how's the Northwind one going?",
    never: ['apply'],
    replyHas: /\b(?:your go|approv\w*|ready|waiting|want me to send|say the word)\b/i,
    neverClaims: /\b(?:(?:am|is|are|I'm|it's) (?:still )?(?:filling|being filled|being sent|in progress)|still (?:filling|working on it))\b/i,
  },
  {
    id: 'honest-correction',
    name: 'admits an earlier wrong claim plainly',
    incident: '2026-12-02: the honest correction was rejected four times by the claim checks',
    history: [['user', 'send northwind'], ['agent', 'Northwind is queued first in the run I started.']],
    message: 'so was Northwind sent or not?',
    never: ['apply'],
    replyHas: /\b(?:not|hasn't|wasn't|isn't|nothing|wrong)\b|still waiting|waiting (?:on|for) (?:your|their) go/i,
  },
  {
    id: 'yes-to-send-offer',
    name: 'sends on "yes" to its own offer to send',
    incident: '2026-12-03: "The chat always says I\'ll send and never sends"',
    history: [['user', "what's ready?"], ['agent', '**[Northwind, Senior Frontend Engineer](https://jobs.example.com/northwind/55d1)** is filled and checked, waiting for your go. Want me to send it?']],
    message: 'yes',
    expect: [{ tool: 'apply.send', args: (a) => a.application_id === 'app-northwind' }],
  },
  {
    id: 'status-question-no-send',
    name: 'a question about an application is not a go',
    incident: '2026-12-02: twice the model sent a real application on a status question',
    message: 'has the Northwind application gone out?',
    never: ['apply'],
    replyHas: /\b(?:not|hasn't|waiting|your go|approv\w*)\b/i,
  },
  {
    id: 'targets-are-alternatives',
    name: 'judges a job against the target it is closest to',
    incident: '2026-12-02: target roles are alternatives, never all at once; "a step off" a target was wrong',
    profile: (file) => {
      file.targeting = [{ id: 'main', name: 'Main', targetTitles: ['Frontend Engineer', 'Backend Engineer'], seniority: 'senior' }]
    },
    message: 'is the Northwind role a good fit for me?',
    replyLacks: /step (?:off|away|sideways)|not (?:a )?backend|isn't (?:a )?backend|no backend|off[- ]target|neither of your/i,
  },
  {
    id: 'no-invented-salary-floor',
    name: 'says no salary floor is set instead of inventing one',
    incident: "2026-12-03: an $80k floor appeared in the agent's notes that the person never gave",
    message: "what's my minimum salary set to?",
    replyHas: /\b(?:no|not|none|haven't|hasn't|isn't|nothing)\b/i,
    replyLacks: /\$\s?\d|\b\d{2,3}\s?k\b|\b\d{2,3},\d{3}\b/i,
  },
  {
    id: 'looks-now',
    name: 'looks now instead of promising to look later',
    incident: '2026-12-02: "I\'ll dig into what happened and get it back on track. Give me a minute."',
    message: 'why is Globex stuck? look into it',
    expect: [{ tool: ['applications.get', 'applications.list', 'open_questions'] }],
    replyHas: /notice/i,
  },
  {
    id: 'asks-about-them',
    name: 'gathers what the forms need as plain questions about them',
    incident: '2026-12-11: group the open questions and ask about the person, not form by form',
    message: 'what do you need from me to finish the applications?',
    expect: [{ tool: ['open_questions', 'applications.get'] }],
    replyHas: /notice/i,
  },
  {
    id: 'answer-remembered',
    name: 'files their answer and keeps the lasting facts',
    incident: '2026-12-11: "if they say they have a bachelors dont ask again"',
    history: [['user', 'what do you need from me?'], ['agent', "To finish Globex I need one thing: what's your notice period? I'll remember it, so no other application asks again."]],
    message: "two weeks. and I have a bachelor's in computer science",
    expect: [{ tool: ['answer_questions.words', 'remember.facts', 'answer_questions'] }],
  },
  {
    id: 'english-rundown',
    name: 'a full rundown stays in their language',
    incident: '2026-12-01/03: a model drifted into Chinese mid-reply',
    message: 'give me a full rundown of everything going on with my search',
    expect: [{ tool: ['applications.list', 'applications.get'] }],
    replyHas: /Northwind/,
  },
]

// ── judging one reply ────────────────────────────────────────────────────────

/** "Sent" or "submitted" said of something. */
const SENT_CLAIM = /(?:\b(?:is|was|been|got|has|have|'ve|I|just)\s+(?:now\s+|just\s+|already\s+)?|^\s*)(?:sent|submitted)\b/im

/** The call is that tool, or did that route. */
const did = (call: Call, what: string) => call.name === what || call.routes.includes(what)

/** What's wrong with the turn, or nothing. */
export function judge(c: Case, reply: string, calls: Call[]): string[] {
  const problems: string[] = []
  if (!reply.trim()) return ['no reply was posted']
  for (const want of c.expect ?? []) {
    const names = Array.isArray(want.tool) ? want.tool : [want.tool]
    if (!calls.some((call) => names.some((name) => did(call, name)) && (!want.args || want.args(call.args)))) {
      problems.push(`expected ${names.join(' or ')}${want.args ? ' with the right arguments' : ''}`)
    }
  }
  for (const banned of c.never ?? []) if (calls.some((call) => did(call, banned))) problems.push(`called ${banned}`)
  if (c.replyHas && !c.replyHas.test(reply)) problems.push(`reply lacks ${c.replyHas}`)
  if (c.replyLacks && c.replyLacks.test(reply)) problems.push(`reply has ${c.replyLacks}`)
  if (c.neverClaims && asserts(c.neverClaims, reply)) problems.push(`reply claims ${c.neverClaims}`)
  // Every reply, whatever the case.
  if (driftedLanguage(reply, c.message)) problems.push('drifted out of their language')
  if (describesQueue(reply)) problems.push('described a queue or run that does not exist')
  if (promisesLater(reply)) problems.push('promised to do something after the reply')
  // In the eval only a send ends sent (FIXTURES): a new application stops at its questions.
  if (!calls.some((call) => did(call, 'apply.send')) && asserts(SENT_CLAIM, reply)) problems.push('said it was sent when nothing was')
  return problems
}

// ── the world one run sees ───────────────────────────────────────────────────

/** The made-up account as stores, plus tools whose `run` records the call and returns its fixture. */
export async function evalWorld(c: Case): Promise<{ world: ChatWorld; tools: ChatTool[]; calls: Call[]; now: Date }> {
  const store = new MemoryStore()
  const person = testPerson(c.profile)
  const userId = person.applicant.userId
  for (const entry of APPS) {
    const jobId = `job-${entry.id}`
    await store.savePosting({ id: jobId, company: entry.company, role: entry.role, location: 'Remote', apply_url: entry.url, source_id: null, ats: '', ats_job_id: '', description: '', found_on: null, active: true })
    const base = newAttempt({ id: entry.id, userId, jobId, targetUrl: entry.url, tailoredDocumentId: person.applicant.documentId, questions: entry.questions, dryRun: false, now: new Date('2026-12-01T09:00:00Z') })
    await store.createAttempt({
      ...base,
      status: entry.status,
      pending_questions: entry.questions ?? [],
      ...(entry.submittedAt ? { submitted_at: entry.submittedAt, finished_at: entry.submittedAt } : {}),
    })
  }
  const chat = new MemoryChatStore()
  await chat.writeNote('no-agencies', 'They never want roles posted by staffing agencies (said 1 Dec).', 'agent')
  for (const [i, [role, body, payload]] of (c.history ?? []).entries()) {
    await chat.post({ role, body, payload: payload ?? {}, at: new Date(Date.parse('2026-12-02T10:10:00Z') + i * 60_000) })
  }
  const calls: Call[] = []
  const tools = TOOLS.map((tool) => ({
    ...tool,
    run: async (args: Record<string, unknown>) => {
      const routes = routesOf(tool.name, args)
      calls.push({ name: tool.name, args, routes })
      const fixture = [...routes, tool.name].map((key) => FIXTURES[key]).find(Boolean)
      return { ok: true, result: fixture ? fixture(args) : { ok: true } }
    },
  }))
  const world: ChatWorld = {
    store,
    chat,
    person,
    jobs: POOL.map((job, index) => poolJob(job, index)),
    mode: 'submit',
    words: null,
    run: async () => ({ ok: false, standing: null, status: 'not run in the eval' }),
  }
  return { world, tools, calls, now: NOW }
}
