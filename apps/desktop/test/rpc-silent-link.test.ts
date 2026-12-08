/** The node lets go of a device link nothing came in on for three pings (its path died without a close). */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RpcSession, SILENT_MS } from '../src/main/devices/rpc'
import type { WsConnection } from '../src/main/devices/ws'

afterEach(() => {
  vi.useRealTimers()
})

function fakeConn(): { conn: WsConnection; pings: number; closed: number | null } {
  const state = { pings: 0, closed: null as number | null, conn: null as unknown as WsConnection }
  const closeListeners: Array<(code: number) => void> = []
  state.conn = {
    lastHeardAt: Date.now(),
    get isOpen() {
      return state.closed === null
    },
    onMessage: () => () => undefined,
    onClose: (listener: (code: number) => void) => {
      closeListeners.push(listener)
      return () => undefined
    },
    sendText: () => undefined,
    ping: () => {
      state.pings += 1
    },
    close: (code: number) => {
      state.closed = code
      for (const listener of closeListeners) listener(code)
    },
  } as unknown as WsConnection
  return state
}

describe('a silent device link', () => {
  it('is pinged while it answers and let go once nothing came in for three pings', () => {
    vi.useFakeTimers()
    const fake = fakeConn()
    const ended: number[] = []
    const session = new RpcSession(fake.conn, { deviceId: 'phone', call: async () => null, onHello: () => undefined, onClose: (_s, code) => void ended.push(code) })
    session.facts = { name: 'Phone', kind: 'phone' } as never
    // It answers (a pong counts as heard): kept.
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(25_000)
      ;(fake.conn as { lastHeardAt: number }).lastHeardAt = Date.now()
    }
    expect(fake.closed).toBeNull()
    expect(fake.pings).toBe(6)
    // Then nothing: let go after SILENT_MS, not before.
    vi.advanceTimersByTime(SILENT_MS - 25_000)
    expect(fake.closed).toBeNull()
    vi.advanceTimersByTime(50_000)
    expect(fake.closed).toBe(4008)
    expect(ended).toEqual([4008])
  })
})
