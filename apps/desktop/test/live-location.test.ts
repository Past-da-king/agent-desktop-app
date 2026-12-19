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
  it('pages a route without dropping the remaining points', async () => {
    const now = Date.now()
    for (let i = 0; i < 3; i++) acceptLiveLocation('page-phone', { lat: -29, lng: 30 + i / 1000, timestamp: new Date(now - 3000 + i * 1000).toISOString() })
    const tool = liveLocationTools().find(t => t.spec.name === 'location_live_read')!
    const first = JSON.parse(await tool.run({ since: new Date(now - 4000).toISOString(), device: 'page-phone', limit: 1 }, {} as any) as string)
    expect(first.points).toHaveLength(1)
    expect(first.more).toBe(true)
    const second = JSON.parse(await tool.run({ since: first.next_since, device: 'page-phone', limit: 5 }, {} as any) as string)
    expect(second.points).toHaveLength(2)
    expect(second.more).toBe(false)
  })
  it('deduplicates retries from one device', () => {
    const event = { event_id: 'retry-1', lat: -29, lng: 30, timestamp: new Date().toISOString() }
    acceptLiveLocation('retry-phone', event)
    acceptLiveLocation('retry-phone', event)
    expect(readLiveLocations(undefined, 'retry-phone')).toHaveLength(1)
  })
  it('rejects invalid coordinates and timestamps', () => {
    expect(() => acceptLiveLocation('a', {lat: 999, lng: 0, timestamp: new Date().toISOString()})).toThrow()
    expect(() => acceptLiveLocation('a', {lat: 1, lng: 0, timestamp: 'bad'})).toThrow()
    expect(() => readLiveLocations('bad')).toThrow()
  })
  it('returns distance, ETA and the next turn from a route', async () => {
    acceptLiveLocation('nav-phone', { lat: -29.5, lng: 30.2, speed_kmh: 90, timestamp: new Date().toISOString() })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ code: 'Ok', routes: [{ distance: 5000, duration: 300, geometry: { coordinates: [[30.2, -29.5], [30.3, -29.5]] }, legs: [{ steps: [{ distance: 2000 }, { name: 'R56', maneuver: { type: 'turn', modifier: 'left' } }] }] }] }) })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const tool = liveLocationTools().find(t => t.spec.name === 'nav_status')!
      const answer = JSON.parse(await tool.run({ destination: '-30,29', device: 'nav-phone' }, {} as any) as string)
      expect(fetchMock.mock.calls[0]![0]).toContain('/routed-foot/route/v1/foot/')
      expect(answer.mode).toBe('walking')
      expect(answer.eta_seconds).toBe(300)
      expect(answer.next_turn.distance_m).toBe(2000)
      expect(answer.instruction).toContain('left onto R56')
      expect(answer.instruction).toContain('90 kilometres per hour')
      acceptLiveLocation('nav-phone', { lat: -29.51, lng: 30.2, accuracy_m: 5, timestamp: new Date().toISOString() })
      const reroute = JSON.parse(await tool.run({ destination: '-30,29', device: 'nav-phone' }, {} as any) as string)
      expect(reroute.off_route).toBe(true)
      expect(reroute.instruction).toContain('rerouting')
      await tool.run({ destination: '-30,29', device: 'nav-phone', mode: 'driving' }, {} as any)
      expect(fetchMock.mock.calls.at(-1)![0]).toContain('router.project-osrm.org/route/v1/driving/')
    } finally { vi.unstubAllGlobals() }
  })
  it('does not navigate without a fresh position', async () => {
    const tool = liveLocationTools().find(t => t.spec.name === 'nav_status')!
    await expect(tool.run({ destination: '1,2', device: 'missing' }, {} as any)).rejects.toThrow('No recent live location')
  })
})
