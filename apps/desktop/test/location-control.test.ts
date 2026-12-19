import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { startControl, callControl } from '../src/headless/control'
import { LOCATION_CONTROL, registerLocationControl } from '../src/headless/location-control'
import { acceptLiveLocation } from '../src/main/devices/live-location'

describe('local location control', () => {
  it('uses the owner-only socket and the normal linked-device hub', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'location-control-'))
    const handlers = new Map<string, (...args: any[]) => unknown>()
    const ipc = { handle: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler), invoke: async (name: string, args: unknown[]) => handlers.get(name)!({}, ...args) }
    const call = vi.fn().mockResolvedValue({ ok: true, state: 'done', text: 'started' })
    const hub = { list: async () => [{ id: 'phone', name: 'A35', online: true, tools: ['location_live_start', 'location_live_stop'] }], call }
    registerLocationControl(ipc as never, () => hub as never)
    const server = await startControl(dir, ipc as never)
    try {
      expect(statSync(join(dir, 'control.sock')).mode & 0o777).toBe(0o600)
      const started = await callControl(dir, LOCATION_CONTROL.start, ['A35', { minutes: 1 }])
      expect(started).toMatchObject({ device: 'phone' })
      expect(call).toHaveBeenCalledWith('phone', 'location_live_start', { minutes: 1 })
      acceptLiveLocation('phone', { lat: -29, lng: 30, timestamp: new Date().toISOString() })
      const points = await callControl(dir, LOCATION_CONTROL.read, ['phone']) as unknown[]
      expect(points.length).toBeGreaterThan(0)
      await callControl(dir, LOCATION_CONTROL.stop, ['A35'])
      expect(call).toHaveBeenCalledWith('phone', 'location_live_stop', {})
      await expect(callControl(dir, 'agent:unrelated')).rejects.toThrow()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
