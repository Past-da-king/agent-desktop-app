import { describe, expect, it } from 'vitest'

import { clipboardText } from '../src/renderer/openui/lang'

const draft = 'Friday EOD\n\n- Shipped the _booking_ fix\n- Reviewed the redirects\n\nThanks!'
const card = [
  '```openui-lang',
  'root = Card([draft])',
  `draft = MarkDownRenderer(${JSON.stringify(draft)}, "sunk")`,
  '```',
].join('\n')

describe('chat clipboard text', () => {
  it('copies a card-only draft verbatim', () => {
    expect(clipboardText(card)).toBe(draft)
  })

  it('keeps prose and its spacing around the draft', () => {
    expect(clipboardText(`Start\n\n\n${card}\n\nEnd\n`)).toBe(`Start\n\n\n${draft}\n\nEnd\n`)
  })

  it('retains a literal OpenUI example inside a longer ordinary code fence', () => {
    const example = '````md\r\n' + card + '\r\n````\r\n'
    expect(clipboardText(example)).toBe(example)
  })

  it('never exposes a malformed or still streaming OpenUI program', () => {
    expect(clipboardText('Draft\n~~~openui-lang\r\nroot = ')).toBe('Draft')
  })
})
