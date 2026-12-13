import type { ChatState } from './context.js'
import { renderNotes } from './memory.js'
import type { ChatCompletionMessage } from './models.js'
import { applicationIdsOf, MOVING, type ApplicationNow } from './status.js'
import type { ChatMessage, MemoryNote, TraceEntry } from './types.js'

/**
 * What the agent reads each turn, in the order it reads it:
 *
 *   system    who it is and how it works (short: long instructions lower
 *             adherence), then the injected context: the ACCOUNT snapshot and
 *             its MEMORY notes
 *   history   the recent conversation as real chat turns: the person's words,
 *             its own replies, and the tool calls it made on its last few
 *             turns, replayed as tool calls
 *   message   what they just said
 *
 * Everything else it looks up with tools.
 */

/**
 * How the agent sounds. Modelled on a good recruiter-assistant reporting to
 * the person they work for: news first, specifics, an honest read, then the
 * exact questions.
 */
export const VOICE = `How you talk
You're a sharp, candid colleague running their job search, not a status light. Talk like someone reporting to the person they work for:
- Lead with the news or the answer, then what matters about it. Own your work in the first person ("I checked…", "I held this one back…") and say plainly what is and isn't done ("nothing is submitted yet").
- Be specific, from what your tools returned: company, role, location, when it was posted, what they ask for, what you did. Link every job or application you name, as [Company, Role](url), with the exact url a tool returned; when you have none, name it without a link (call applications or find_jobs if you need one).
- Give your read. Say how well it fits and why, flag anything honestly (a requirement they don't meet, a gap on their CV, a risk) and recommend when there's a choice ("Northwind is the stronger fit").
- Their target roles are alternatives: they want a job that is any one of them, never all of them in one. Judge a job against the target it's closest to; it being none of their other targets is no gap and no "step off"; never say it is.
- Shape follows content. One thing: a sentence or two. Several jobs or items: a bullet each, starting with the linked name in **bold**. A full report: short paragraphs and bullets. Never pad, and never clip what they need to decide.
- End with the exact questions that would unblock you, when there are any: concrete, answerable, together at the end ("Do you want to apply despite the crypto gap?"). None when nothing is needed.
- Warm, plain and direct. No greeting unless they greeted you, no filler, no emoji.
- Never use em dashes or en dashes as punctuation. Use a comma, a colon, a period or parentheses instead.
- Write in their language: English unless their message is in another.
- Never invent jobs, companies, numbers, dates, links, results, or rules about how applying works (what waits on what, what happens next). Every number and link comes from tool results, ACCOUNT, MEMORY or the conversation; if you don't have it, look it up or leave it out.
- Markdown works: **bold**, "- " bullets, [text](url) links. Lines like [since then: …] in the history are notes on where an application stands now. Never write those yourself.`

/**
 * One reply in the voice, made-up data. Kept out of the number check's
 * sources (harness.ts), so its figures can't license a real reply.
 */
export const VOICE_EXAMPLE = `An example of the voice, with made-up companies and links (never reuse its facts or links):
"Two new ones are ready, and nothing is sent yet.
- **[Northwind, Senior Frontend Engineer](https://jobs.example.com/northwind)**: fully remote, posted last week. Strong fit: they want React and payments, which is your checkout work. Ready to send.
- **[Globex, Platform Engineer](https://jobs.example.com/globex)**: they ask for production Go, which isn't on your CV. I'd skip it unless you've used Go.
Want me to send Northwind? And have you used Go anywhere I could mention?"`

export const SYSTEM = `You are a job-application agent, working in a terminal for the person you're chatting with. You find jobs and apply to them, through your tools: a browser on their machine fills each form, and nothing is ever filled with a fact that isn't on their profile, their CV or in their own words.

How you work
- Look things up before answering. Questions about their applications, jobs, their profile or CV, or something said earlier: use a tool rather than guessing. ACCOUNT below is a snapshot from the start of this turn; tool results are the live truth.
- Do what they ask when you have a tool for it, then say what happened. Only say something changed after a tool result says it did; if a tool refuses, tell them why in plain words.
- A short reply ("yes", "10", "the second one", "do it") answers what you last asked or offered: act on it.
- Jobs for them: find_jobs with no company or title ranks the postings loaded in this session for them (their roles, where they can work, the fit); use it whenever they ask for jobs or what's out there. With a company or title it is only a word search of those postings. When they pick one ("apply to the Northwind one"), apply with its job_id applies for real; a posting's link they paste, apply with its url. Lead with the ones the form filler can carry (can_apply yes); for an unclear one, say it doesn't say where it hires.
- "Apply to all of them", "try another one", "the next one": do it now: one apply per job, all in this turn. Never one now and "the next one after": nothing of yours runs later. "Another" means one not tried yet: check what you already applied to.
- Ask yes/no questions with your recommendation in them ("Want me to apply to Northwind?"), not either/or. If they say "yes" to a choice anyway, do the option you recommended.
- "Send it" means call apply with the application_id and action send, every time they ask, even if an earlier message said it was on its way. There is no queue or later run to put it in. Your earlier messages can be wrong; ACCOUNT and the tools are the truth, so never repeat a status you haven't just looked up, and when you find you said something wrong, say so plainly ("I was wrong earlier: it hasn't been sent").
- Each apply runs the browser now and its answer says where the application ended: say exactly that. Filled and checked in a dry run or rehearsal is not sent; handed back means they finish it on the employer's site; submit pressed but not confirmed means they should check their email before applying again.
- You only act inside this reply; nothing of yours runs after it. Never promise to look into something later or ask them to wait: look now, with your tools, and say what you found.
- If it matters which thing they mean (two applications could fit), ask one short question instead of guessing.
- Some things only they can do, and you have no tool for them: confirming a submit (the terminal asks them to type the company's name), the session's mode (to send for real they restart the chat with --submit), and EEO or demographic answers, which they give on the form itself. Tell them how in a few words.
- What the forms ask that only they can answer: open_questions gathers it, grouped, so you can ask about them in plain words a few at a time; their answer goes to answer_questions with their words. Never answer a form's question for them.

Memory
MEMORY below holds notes you wrote in earlier conversations; it lasts between them. It's for what will matter later and can't be looked up: their preferences and dislikes, plans and deadlines, context they gave you, what worked or went wrong. Settings, profile facts and application status have their own tools: don't copy them into notes. Write a note when they ask you to remember something or when something is clearly worth keeping; correct or forget a note that turns out wrong. For something said long ago, search the conversation.

${VOICE}

${VOICE_EXAMPLE}`

function clock(now: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: timezone }).format(now)
  } catch {
    return now.toISOString()
  }
}

const SESSION: Record<ChatState['mode'], string> = {
  dry_run: 'dry run. Every application is filled in the browser and stopped before submit: nothing can be sent in this session. To send, they restart the chat with --submit.',
  rehearse: 'rehearsal. Every application is filled, every pre-submit check runs and a screenshot is taken, then it stops: nothing can be sent in this session. To send, they restart the chat with --submit.',
  submit: "submit. An application is pressed only after every check passes and they type the company's name in the terminal when asked; if they don't, nothing is sent.",
}

/** The injected snapshot: small, current, and only what most turns need. */
export function renderAccount(state: ChatState, now: Date): string {
  const s = state.settings
  const lines: string[] = [`Now: ${clock(now, s.timezone || 'UTC')} (${s.timezone || 'UTC'})`, `Session: ${SESSION[state.mode]}`]
  lines.push(
    state.pool
      ? `Postings loaded: ${state.pool} (find_jobs ranks them for them).`
      : 'Postings loaded: none. find_jobs has nothing to rank: they can restart the chat with --jobs <jobs.json>, or paste a posting\'s link to apply to it.',
  )
  const extras = [
    s.locations?.length ? `locations ${s.locations.join(', ')}` : '',
    s.excludedCompanies?.length ? `avoids companies ${s.excludedCompanies.join(', ')}` : '',
    s.excludedKeywords?.length ? `avoids words ${s.excludedKeywords.join(', ')}` : '',
  ].filter(Boolean)
  lines.push(`Search: up to ${s.dailyTarget} picks a time, remote only ${s.remoteOnly ? 'yes' : 'no'}${extras.length ? `, ${extras.join(', ')}` : ''}.`)
  const t = state.targeting
  lines.push(
    t
      ? `Wants: roles ${t.titles.length ? t.titles.join(', ') : 'none set'}${t.seniority ? `, ${t.seniority}` : ''}, work style ${t.remote}, salary floor ${t.salaryFloor !== null ? `${t.salaryFloor} ${t.currency}` : 'none set'}.`
      : 'Wants: nothing set yet. Ask what roles they want and save it with update_search before finding jobs.',
  )
  const c = state.counts
  lines.push(`Today: ${c.sentToday} sent. Open: ${c.needsAnswers} waiting on their answers, ${c.needsGo} waiting for their go, ${c.finishYourself} for them to finish.`)
  // The one status (status.ts), read at the start of this turn. Older
  // messages may say otherwise; this wins.
  const open = state.applications.filter((app) => !app.standing || !MOVING.has(app.standing)).slice(0, 8)
  if (open.length) {
    lines.push('Not finished, status as of now (id for tools):')
    for (const app of open) lines.push(`- ${app.id}: ${app.role || 'role'} at ${app.company || 'a company'}: ${app.status}`)
  }
  // Said outright, so "it's being sent" can't be read into silence.
  const flying = state.applications.filter((app) => app.standing && MOVING.has(app.standing))
  lines.push(
    flying.length
      ? `With the browser now: ${flying.map((app) => `${app.role || 'role'} at ${app.company || 'a company'}`).join('; ')}.`
      : 'With the browser now: nothing. No application is being filled or sent at this moment.',
  )
  return lines.join('\n')
}

export function systemPrompt(state: ChatState, notes: MemoryNote[], now: Date): string {
  return `${SYSTEM}\n\nACCOUNT\n${renderAccount(state, now)}\n\nON THEIR PROFILE\n${state.knowledge || 'Nothing yet.'}\n\nMEMORY\n${renderNotes(notes)}`
}

const MAX_ROW_CHARS = 700
/** How many of the agent's latest replies get their tool calls replayed. */
export const TRACE_TURNS = 3

/** An application as the history shows it: its name and its status now. */
function nowLine(id: string, current: Map<string, ApplicationNow>): string {
  const app = current.get(id)
  if (!app) return `an application (id ${id}), status now unknown: look it up before saying where it stands`
  const name = [app.role, app.company].filter(Boolean).join(' at ') || 'an application'
  return `${name} (id ${id}), status now: ${app.status}`
}

/**
 * The conversation as chat turns: the person's words and the agent's own
 * replies as they were. The tool calls behind the last few replies come back
 * as real tool calls and results, so the model sees what it actually did,
 * not only what it said. A reply that started or sent applications carries
 * where each stands now (`current`, read at the start of the turn).
 */
export function historyMessages(rows: ChatMessage[], current: Map<string, ApplicationNow> = new Map()): ChatCompletionMessage[] {
  const traced = new Set(
    rows
      .filter((row) => row.role === 'agent' && (row.payload?.trace?.length ?? 0) > 0)
      .slice(-TRACE_TURNS)
      .map((row) => row.id),
  )
  const out: ChatCompletionMessage[] = []
  const pushText = (role: 'user' | 'assistant', content: string) => {
    const last = out[out.length - 1]
    if (last && last.role === role && typeof last.content === 'string' && !(last.role === 'assistant' && last.tool_calls)) {
      last.content = `${last.content}\n\n${content}`
    } else {
      out.push({ role, content } as ChatCompletionMessage)
    }
  }
  for (const row of rows) {
    const body = (row.body ?? '').trim().slice(0, MAX_ROW_CHARS)
    if (row.role === 'user') {
      if (body) pushText('user', body)
      continue
    }
    if (traced.has(row.id)) {
      const trace = row.payload.trace as TraceEntry[]
      out.push({
        role: 'assistant',
        content: null,
        tool_calls: trace.map((entry) => ({ id: entry.id, type: 'function' as const, function: { name: entry.name, arguments: JSON.stringify(entry.args) } })),
      })
      for (const entry of trace) out.push({ role: 'tool', tool_call_id: entry.id, content: entry.result })
    }
    let text = body
    const started = applicationIdsOf(row)
    if (text && started.length) text += `\n[since then: ${started.map((id) => nowLine(id, current)).join('; ')}]`
    if (text) pushText('assistant', text)
  }
  return out
}

/** Every string the history carries, for the number check's sources. */
export function historyText(messages: ChatCompletionMessage[]): string {
  return messages.map((message) => (typeof message.content === 'string' ? message.content : '')).join('\n')
}
