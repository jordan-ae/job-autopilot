import { newNumbersIn, numbersIn } from '../ai/facts.js'

/**
 * The few checks a finished reply must pass before the user reads it. The
 * tools already make the dangerous things structural — there is no tool for
 * turning Autopilot on, consent or money — so what's left to check is the
 * prose itself: that it states nothing it wasn't given, claims no change no
 * tool made, and stays in the user's language. A failed check doesn't swap
 * in a stock line: the draft goes back to the model with the reason, and it
 * writes the reply again.
 */

/** Letters from scripts other than Latin: a reply in them to a message without them drifted language. */
const NON_LATIN = /[Ѐ-ӿ֐-ۿऀ-ॿ฀-๿぀-ヿ㐀-鿿가-힯]/

/** "[Plans card]", "[card: …]": a stand-in for a card the chat already shows. */
const PLACEHOLDER = /\[[^\]\n]{2,60}\]/

/**
 * First-person claims of having changed a setting or saved something — the
 * claim the old pipeline made with nothing behind it ("Got it — remote only
 * stays on"). Narrow on purpose: "I sent 3 today" (Autopilot's own work) and
 * "I can change that" are not claims of a change made this turn.
 */
const CHANGE_CLAIM =
  /\b(?:I(?:'ve| have)|I just|I)\s+(?:now\s+|also\s+|just\s+)?(?:saved|updated|changed|set|switched|paused|resumed|added|removed|scheduled|noted|raised|lowered|bumped|turned)\b|^\s*(?:done|saved|updated|got it[^.!?\n]{0,40}\b(?:saved|updated|set|on|off))\b/im

/** The same claim about the thing instead of the speaker: "Autopilot is now starting today's applications". */
const STATE_CLAIM =
  /\b(?:is|are|'s|has been|have been)\s+now\s+(?:on|off|paused|resumed|set|starting|started|running|live|remote|saved|updated|sent|submitted|scheduled|skipped)\b|\b(?:started|kicked off)\s+(?:today'?s|the|your)\s+(?:run|applications)\b/i

/**
 * There is no queue, line or run to put an application in: "send" hands it
 * straight to the browser. 12-02: after the old pipeline said "queued at the
 * front", the agent repeated "Northwind is queued first in the run I started" for
 * four hours and never called the send tool.
 */
const QUEUE_FICTION =
  /\bqueued\b|\b(?:first|next) in line\b|\bfront of the (?:queue|line)\b|\b(?:first|next)(?: thing| one)? (?:going out|up|in (?:the|this|today'?s|my) run)\b|\b(?:in|into) (?:the|this|today'?s|my) (?:queue|batch)\b|\brun I(?:'ve| have)? (?:just )?(?:started|kicked off|began|launched)\b/i

/**
 * Something being sent, filled or "in progress" — only true while an
 * application is with the browser. 12-02: "Not yet — the run is still in
 * progress" about an application that sat waiting for their go, with
 * nothing in flight at all.
 */
const IN_FLIGHT_CLAIM =
  /\b(?:in progress|under ?way|being (?:sent|submitted|filled|processed)|going out|on its way|in the works)\b|\b(?:in|with) the browser(?: now)?\b|\bthe run is (?:still )?(?:going|running|on)\b|\b(?:the second|the moment|as soon as|once|when) it(?:'s| is| has been| gets)? ?(?:submitted|submits|sent|lands|goes out)\b/i

/** Words that deny or correct: "there's no queue", "I was wrong when I said it was first in line". */
const DENIES = /\b(?:no|not|never|nothing|none|nor|wrong|isn't|wasn't|hasn't|haven't|didn't|doesn't|aren't|won't|can't|cannot)\b|n't\b/i

/**
 * Does any clause assert it? Checked clause by clause, skipping clauses that
 * deny or correct, so "No — I was wrong: there's no run, nothing is with the
 * browser" passes while "Not yet — the run is still in progress" does not
 * (12-02: the honest correction was rejected four times as a whole).
 */
export function asserts(pattern: RegExp, text: string): boolean {
  return text
    .split(/[.!?;:\n]+|\s[—–-]\s|,\s*(?:but|and|so)\s/)
    .some((clause) => pattern.test(clause) && !DENIES.test(clause))
}

/** An earlier message saying an application was queued, in a run or being sent. */
export function claimsInFlight(text: string): boolean {
  return asserts(QUEUE_FICTION, text) || asserts(IN_FLIGHT_CLAIM, text)
}

/** A queue, line or run an application waits in (there is none). The eval asserts this on every reply. */
export function describesQueue(text: string): boolean {
  return asserts(QUEUE_FICTION, text)
}

/** Work promised for after the reply (nothing of the agent's runs then). The eval asserts this on every reply. */
export function promisesLater(text: string): boolean {
  return LATER_PROMISE.test(text)
}

/** Written in a script their message isn't in. */
export function driftedLanguage(reply: string, message: string): boolean {
  return NON_LATIN.test(reply) && !NON_LATIN.test(message)
}

/**
 * Work promised for after the reply. The agent only acts inside a turn —
 * nothing of it runs once the reply is sent (12-02: "I'll dig into what
 * happened and get it back on track. Give me a minute.").
 */
const LATER_PROMISE =
  /\bgive me (?:a|one) (?:minute|moment|sec(?:ond)?|bit)\b|\bbear with me\b|\bhang (?:on|tight)\b|\bI(?:'ll| will) (?:dig into|look into|investigate|get back to you|get (?:it|this|that|things) back on track|find out (?:what|why|how)|figure out (?:what|why|how)|check (?:into|on) (?:it|this|that|what|why))\b|\bI(?:'ll| will) (?:send|apply to|try|do|start|queue) the (?:next|rest|others)\b|\bonce (?:it'?s|that'?s|this one'?s) (?:done|in|through|submitted|sent)\b[^.!?\n]*\bI(?:'ll| will)\b/i

/** Clock times ("9:05", "6pm") are converted to their timezone, so their digits needn't appear in the sources. */
const CLOCK = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b/gi

/** The sources' numbers, also without leading zeros: an ISO "2026-12-02T09:05" says 2 and 9 too. */
function allowedNumbers(sources: string): Set<string> {
  const allowed = numbersIn(sources)
  for (const value of [...allowed]) if (/^\d+$/.test(value)) allowed.add(String(Number(value)))
  return allowed
}

/** A markdown link's target, or a bare one. */
const LINK_URL = /https?:\/\/[^\s)\]>"']+/g
/** [text](url): a link, not a card stand-in. */
const MD_LINK = /\[([^\]\n]*)\]\((?:https?:|mailto:)[^)\s]*\)/g

/** Links the reply gives that no tool result, snapshot or message contains. */
export function inventedLinks(reply: string, sources: string): string[] {
  const known = new Set((sources.match(LINK_URL) ?? []).map((url) => url.replace(/[.,;:]+$/, '')))
  return [...new Set((reply.match(LINK_URL) ?? []).map((url) => url.replace(/[.,;:]+$/, '')))].filter((url) => !known.has(url))
}

export interface ReplyCheckInput {
  reply: string
  /** Their message this turn. */
  message: string
  /** Everything the model was given or found: system, history, tool results. */
  sources: string
  /** A write tool succeeded this turn. */
  wroteSomething: boolean
  /** No application is with the browser (ACCOUNT) — so none is being sent. Omitted when unknown. */
  nothingInFlight?: boolean
  /** A card will show under the reply. False: "the card below" points at nothing (12-02). Omitted when unknown. */
  cardBelow?: boolean
  /** Only the checks against facts (empty, language, links, numbers), none of the prose rules. */
  coreOnly?: boolean
}

/** "the card below", "the card for it is below", "below is the card". */
const CARD_BELOW = /\b(?:card|button)s?\b[^.!?\n]{0,24}\bbelow\b|\bbelow\b[^.!?\n]{0,24}\b(?:card|button)s?\b/i

/** The first rule a draft breaks, said so the model can fix it — or null when it's clean. */
export function replyProblem(input: ReplyCheckInput): string | null {
  const reply = input.reply.trim()
  if (!reply) return 'it was empty'
  if (NON_LATIN.test(reply) && !NON_LATIN.test(input.message)) return 'it was not written in the language of their message (write in English)'
  const links = inventedLinks(reply, input.sources)
  if (links.length > 0) return `it linked ${links.join(', ')}, which no tool returned — link only URLs from tool results`
  // Links are prose's own; what's left in brackets is a card stand-in.
  const prose = reply.replace(MD_LINK, '$1').replace(LINK_URL, ' ')
  const invented = newNumbersIn(prose.replace(CLOCK, ' '), allowedNumbers(input.sources))
  if (invented.length > 0) return `it stated numbers that appear in no tool result, ACCOUNT, MEMORY or message (${invented.join(', ')}) — look them up or leave them out`
  if (input.coreOnly) return null
  if (PLACEHOLDER.test(prose)) return 'it used a bracketed stand-in for a card (cards show themselves; never write those)'
  if (input.cardBelow === false && CARD_BELOW.test(prose)) {
    return 'it pointed at a card below, but none comes with this reply — say "the card above" if you mean an earlier one, or link the job'
  }
  if (LATER_PROMISE.test(prose)) {
    return "it promised to do something after this reply — you can't: nothing of yours runs once it's sent. Look now with your tools and say what you found, or say what they can do"
  }
  if (input.nothingInFlight && !input.wroteSomething && asserts(IN_FLIGHT_CLAIM, prose)) {
    return "it says something is being sent or is in progress, but nothing is (ACCOUNT shows no application in progress, and nothing was sent this turn). Say each one's real status from ACCOUNT or a tool; if an earlier message of yours said otherwise, say plainly that it was wrong"
  }
  if (asserts(QUEUE_FICTION, prose)) {
    return "it described a queue, line or run an application waits in — there is none. To send one, call apply with its application_id and action 'send'; otherwise say plainly what its status is (look it up with applications)"
  }
  if (!input.wroteSomething && (CHANGE_CLAIM.test(prose) || STATE_CLAIM.test(prose))) {
    return 'it claims a change was made, but no tool made a change this turn — call the tool that does it, or say what you will do instead'
  }
  return null
}
