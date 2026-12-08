import { afterEach, describe, expect, it, vi } from 'vitest'

import { UPLINK_SILENT_MS, Uplink } from '../src/main/devices/uplink'
import type { WsConnection } from '../src/main/devices/ws'

/** A stand-in link: open until closed, with the clock of the last thing heard and a count of pings sent. */
function fakeConn(at: number) {
  const closeListeners: Array<(code: number) => void> = []
  const conn = {
    isOpen: true,
    lastHeardAt: at,
    pings: 0,
    closedWith: null as number | null,
    ping() {
      conn.pings += 1
    },
    sendText() {},
    onMessage() {
      return () => undefined
    },
    onClose(listener: (code: number) => void) {
      closeListeners.push(listener)
      return () => undefined
    },
    close(code = 1000) {
      if (!conn.isOpen) return
      conn.isOpen = false
      conn.closedWith = code
      for (const listener of closeListeners) listener(code)
    },
    /** The other side went away (1006). */
    drop() {
      conn.close(1006)
    },
  }
  return conn
}

function setup() {
  let clock = 1_000_000
  const conns: Array<ReturnType<typeof fakeConn>> = []
  const uplink = new Uplink({
    target: () => ({ id: 'server', urls: ['https://server.invalid:7788'], fp: 'fp' }),
    pass: () => 'pass',
    facts: () => ({ name: 'PC' }) as never,
    runTool: async () => ({ ok: true, value: null }),
    now: () => clock,
    connect: async () => {
      const conn = fakeConn(clock)
      conns.push(conn)
      return conn as unknown as WsConnection
    },
  })
  return { uplink, conns, advance: (ms: number) => (clock += ms) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the PC link to the answering brain stays up', () => {
  it('pings a live link on every check and keeps it', async () => {
    const { uplink, conns, advance } = setup()
    uplink.start()
    await vi.waitFor(() => expect(conns).toHaveLength(1))
    advance(20_000)
    conns[0]!.lastHeardAt += 20_000
    await uplink.tick()
    expect(conns).toHaveLength(1)
    expect(conns[0]!.pings).toBe(1)
    expect(uplink.target).toBe('server')
    uplink.stop()
  })

  it('dials again when a link that still says open has heard nothing for too long', async () => {
    const { uplink, conns, advance } = setup()
    uplink.start()
    await vi.waitFor(() => expect(conns).toHaveLength(1))
    // The PC slept or the VPN dropped: the socket never closed, but nothing comes in.
    advance(UPLINK_SILENT_MS + 1)
    await uplink.tick()
    expect(conns).toHaveLength(2)
    expect(conns[0]!.isOpen).toBe(false)
    expect(conns[1]!.isOpen).toBe(true)
    expect(uplink.target).toBe('server')
    uplink.stop()
  })

  it('dials again within a second when a link that worked ends, not at the next 15 s check', async () => {
    vi.useFakeTimers()
    const { uplink, conns, advance } = setup()
    uplink.start()
    await vi.waitFor(() => expect(conns).toHaveLength(1))
    advance(60_000)
    conns[0]!.drop()
    expect(uplink.target).toBeNull()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(conns).toHaveLength(2)
    expect(uplink.target).toBe('server')
    uplink.stop()
  })

  it('does not dial every second when the brain closes the link at once (refused)', async () => {
    vi.useFakeTimers()
    const { uplink, conns } = setup()
    uplink.start()
    await vi.waitFor(() => expect(conns).toHaveLength(1))
    conns[0]!.close(4003)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(conns).toHaveLength(1)
    // The regular check still tries again.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(conns).toHaveLength(2)
    uplink.stop()
  })

  it('keeps no link it finished dialling after being stopped', async () => {
    let release: (() => void) | null = null
    const made: Array<ReturnType<typeof fakeConn>> = []
    const uplink = new Uplink({
      target: () => ({ id: 'server', urls: ['https://server.invalid:7788'], fp: 'fp' }),
      pass: () => 'pass',
      facts: () => ({ name: 'PC' }) as never,
      runTool: async () => ({ ok: true, value: null }),
      connect: () =>
        new Promise((resolve) => {
          release = () => {
            const conn = fakeConn(Date.now())
            made.push(conn)
            resolve(conn as unknown as WsConnection)
          }
        }),
    })
    uplink.start()
    await vi.waitFor(() => expect(release).not.toBeNull())
    uplink.stop()
    release!()
    await vi.waitFor(() => expect(made).toHaveLength(1))
    expect(made[0]!.isOpen).toBe(false)
    expect(uplink.target).toBeNull()
  })
})

describe('WsConnection notes when it last heard from the other side', () => {
  it('moves lastHeardAt on any bytes, a ping included', async () => {
    const { WsConnection } = await import('../src/main/devices/ws')
    const { PassThrough } = await import('node:stream')
    const socket = new PassThrough()
    const conn = new WsConnection(socket, true)
    conn.lastHeardAt = 0
    // An unmasked ping frame with no payload, as a server sends it.
    conn.feed(Buffer.from([0x89, 0x00]))
    expect(conn.lastHeardAt).toBeGreaterThan(0)
    conn.close()
  })
})
