import { describe, expect, it } from 'vitest'
import { forTerminal } from './chat.js'

describe('forTerminal', () => {
  it('shows links as text with the url, and bold as bold', () => {
    const shown = forTerminal('**[Northwind, Engineer](https://jobs.example.com/n)** fits.')
    expect(shown).toContain('Northwind, Engineer')
    expect(shown).toContain('https://jobs.example.com/n')
    expect(shown).not.toContain('**')
    expect(shown).not.toContain('](')
  })
})
