/**
 * Stopping a run cannot be undone, so every stop control in the list and the helper view takes two taps: the first
 * arms it ("Stop?"), the second within the window stops, and a swipe across it does neither.
 */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/bridge', () => ({ agent: { helpers: { stop: async () => undefined } }, chat: {} }))

import { isStopArmed, movedTooFar, STOP_ARM_MS, SWIPE_LIMIT_PX, tapStop } from '../src/renderer/lib/stop-guard'
import { StopTap } from '../src/renderer/shell/HelpersPanel'

describe('two taps to stop', () => {
  it('the first tap arms and stops nothing', () => {
    expect(STOP_ARM_MS).toBe(4000)
    expect(tapStop(null, 'a', 1_000)).toEqual({ stop: false, arm: { id: 'a', until: 1_000 + STOP_ARM_MS } })
  })

  it('a second tap inside the window stops once and clears, so a third only arms again', () => {
    const first = tapStop(null, 'a', 1_000)
    const second = tapStop(first.arm, 'a', 1_000 + STOP_ARM_MS - 1)
    expect(second).toEqual({ stop: true, arm: null })
    expect(tapStop(second.arm, 'a', 6_000).stop).toBe(false)
  })

  it('at or after expiry a tap does not stop, it arms afresh', () => {
    const { arm } = tapStop(null, 'a', 1_000)
    for (const now of [1_000 + STOP_ARM_MS, 60_000]) {
      expect(isStopArmed(arm, 'a', now)).toBe(false)
      expect(tapStop(arm, 'a', now)).toEqual({ stop: false, arm: { id: 'a', until: now + STOP_ARM_MS } })
    }
  })

  it('arming another replaces the first', () => {
    const { arm } = tapStop(null, 'a', 1_000)
    expect(isStopArmed(arm, 'b', 1_001)).toBe(false)
    const other = tapStop(arm, 'b', 1_001)
    expect(other.stop).toBe(false)
    expect(isStopArmed(other.arm, 'a', 1_002)).toBe(false)
    expect(isStopArmed(other.arm, 'b', 1_002)).toBe(true)
  })

  it('a press that travels past the limit is a swipe', () => {
    const from = { x: 100, y: 100 }
    expect(movedTooFar(from, from)).toBe(false)
    expect(movedTooFar(from, { x: 100 + SWIPE_LIMIT_PX, y: 100 })).toBe(false)
    expect(movedTooFar(from, { x: 100, y: 100 - SWIPE_LIMIT_PX - 1 })).toBe(true)
    expect(movedTooFar(from, { x: 106, y: 106 })).toBe(true)
  })
})

describe('the stop control', () => {
  const draw = (armed: boolean): string =>
    renderToStaticMarkup(
      createElement(StopTap, { id: 'a', label: 'Loose job', armed, className: 'hp-close hp-stop', title: 'Stop it now', onTap: () => undefined, onDisarm: () => undefined, children: 'X' }),
    )

  it('rests as the X it was', () => {
    const html = draw(false)
    expect(html).toContain('class="hp-close hp-stop"')
    expect(html).toContain('aria-label="Stop Loose job"')
    expect(html).not.toContain('Stop?')
    expect(html).not.toContain('data-stop-tap')
  })

  it('armed, says Stop? and asks to be confirmed', () => {
    const html = draw(true)
    expect(html).toContain('class="hp-close hp-stop armed"')
    expect(html).toContain('data-stop-tap="armed"')
    expect(html).toContain('aria-label="Confirm stop Loose job"')
    expect(html).toContain('<span>Stop?</span>')
    expect(html).toContain('Click again to stop it now')
  })

  it('is styled to stay on screen, clear of the pill, without changing the resting X', () => {
    const css = readFileSync(new URL('../src/renderer/styles/plan.css', import.meta.url), 'utf8')
    const armed = /\.hp-close\.armed,\.hp-close\.armed:hover\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(armed).toContain('opacity:1')
    expect(armed).toContain('background:var(--ec);color:var(--on-ec)')
    expect(css).toContain('.hp-li:has(.hp-close.armed) .hp-card>.pill{visibility:hidden}')
    expect(css).toContain('.hp-stage-bar .btn.armed')
    const resting = /\.hp-close\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(resting).toContain('width:28px;height:28px')
    expect(resting).toContain('opacity:0;pointer-events:none')
  })
})
