/**
 * No em dashes in the chat. Models reach for them
 * constantly, so the prompt asks and this makes sure: every agent post goes
 * through it before it is stored.
 *
 * A dash used as punctuation becomes the punctuation it stood for: a comma
 * between words, nothing after other punctuation or at the start of a line.
 * En dashes inside ranges ("08–20", "Mon–Fri") are left alone; a spaced en
 * dash is punctuation and goes the same way as an em dash.
 */

const DASH = /[ \t]*(?:—|―|\s–\s|--(?=\s))[ \t]*/g

export function noDashes(text: string): string {
  if (!text || !/[—―–]|--\s/.test(text)) return text
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(DASH, (match, offset: number, whole: string) => {
          const before = whole.slice(0, offset).trimEnd()
          const after = whole.slice(offset + match.length)
          // Leading dash ("— note") or a dash list marker: drop it.
          if (!before || /^[-*•]$/.test(before)) return before ? ' ' : ''
          // Trailing dash, or one after punctuation: just a space (or nothing).
          if (!after.trim()) return ''
          if (/[,.;:!?(\[]$/.test(before)) return ' '
          if (/^[,.;:!?)\]]/.test(after)) return ''
          return ', '
        })
        .replace(/ {2,}/g, ' ')
        .replace(/,\s*,/g, ','),
    )
    .join('\n')
}
