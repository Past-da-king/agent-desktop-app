import { describe, expect, it, vi } from 'vitest'
import { acceptLiveLocation, readLiveLocations, liveLocationTools } from '../src/main/devices/live-location'

describe('live location', () => {
  it('keeps authenticated device identity and reads new points', () => {
    const timestamp = new Date().toISOString()
    const p = acceptLiveLocation('phone-a', { device: 'forged', lat: -29.5, lng: 30.2, accuracy_m: 5, speed_kmh: 90, bearing: 15, timestamp })
    expect(p.device).toBe('phone-a')
    expect(readLiveLocations(new Date(Date.parse(timestamp) - 1).toISOString(), 'phone-a')).toContainEqual(p)
    expect(readLiveLocations(undefined, 'other')).not.toContainEqual(p)
  })
  it('rejects invalid coordinates and timestamps', () => {
    expect(() => acceptLiveLocation('a', {lat: 999, lng: 0, timestamp: new Date().toISOString()})).toThrow()
    expect(() => acceptLiveLocation('a', {lat: 1, lng: 0, timestamp: 'bad'})).toThrow()
    expect(() => readLiveLocations('bad')).toThrow()
  })
  it('returns distance, ETA and the next turn from a route', async () => {
    acceptLiveLocation('nav-phone', { lat: -29.5, lng: 30.2, speed_kmh: 90, timestamp: new Date().toISOString() })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ code: 'Ok', routes: [{ distance: 5000, duration: 300, legs: [{ steps: [{ distance: 2000 }, { name: 'R56', maneuver: { type: 'turn', modifier: 'left' } }] }] }] }) })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const tool = liveLocationTools().find(t => t.spec.name === 'nav_status')!
      const answer = JSON.parse(await tool.run({ destination: '-30,29', device: 'nav-phone' }, {} as any) as string)
      expect(answer.eta_seconds).toBe(300)
      expect(answer.next_turn.distance_m).toBe(2000)
      expect(answer.instruction).toContain('left onto R56')
      expect(answer.instruction).toContain('90 km/h')
    } finally { vi.unstubAllGlobals() }
  })
  it('does not navigate without a fresh position', async () => {
    const tool = liveLocationTools().find(t => t.spec.name === 'nav_status')!
    await expect(tool.run({ destination: '1,2', device: 'missing' }, {} as any)).rejects.toThrow('No recent live location')
  })
})
