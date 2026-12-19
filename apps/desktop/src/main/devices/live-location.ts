import { schema, str, type Tool } from '@agent/core'

export interface LivePoint {
  device: string
  lat: number
  lng: number
  accuracy_m: number | null
  speed_kmh: number | null
  bearing: number | null
  timestamp: string
}

const points: LivePoint[] = []
const MAX_POINTS = 15000
const MAX_AGE_MS = 3 * 60 * 60 * 1000

/** Accept positions only from the authenticated device identity supplied by the RPC server. */
export function acceptLiveLocation(device: string, value: unknown, now = Date.now()): LivePoint {
  if (!device || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid location')
  const p = value as Record<string, unknown>
  const lat = p['lat'], lng = p['lng']
  const time = typeof p['timestamp'] === 'string' ? Date.parse(p['timestamp']) : NaN
  const validOptional = (v: unknown) => v == null || (typeof v === 'number' && Number.isFinite(v))
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90 || typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180 || !Number.isFinite(time) || time > now + 60_000 || time < now - MAX_AGE_MS || !validOptional(p['accuracy_m']) || !validOptional(p['speed_kmh']) || !validOptional(p['bearing'])) throw new Error('Invalid location')
  const result: LivePoint = { device, lat, lng, accuracy_m: (p['accuracy_m'] as number | null) ?? null, speed_kmh: (p['speed_kmh'] as number | null) ?? null, bearing: (p['bearing'] as number | null) ?? null, timestamp: new Date(time).toISOString() }
  points.push(result)
  while (points.length > MAX_POINTS || (points.length > 0 && Date.parse(points[0]!.timestamp) < now - MAX_AGE_MS)) points.shift()
  return result
}

export function readLiveLocations(since?: string, device?: string): LivePoint[] {
  const after = since ? Date.parse(since) : -Infinity
  if (Number.isNaN(after)) throw new Error('since must be an ISO timestamp')
  const cutoff = Math.max(after, Date.now() - MAX_AGE_MS)
  return points.filter(p => Date.parse(p.timestamp) > cutoff && (!device || p.device === device))
}

function sentence(step: any, speed: number | null): string {
  const distance = step.distance < 1000 ? `${Math.round(step.distance / 10) * 10} m` : `${(step.distance / 1000).toFixed(1)} km`
  const modifier = step.maneuver?.modifier
  const turn = step.maneuver?.type === 'arrive' ? 'you will arrive' : modifier ? `turn ${modifier}` : 'continue'
  const road = step.name ? ` onto ${step.name}` : ''
  return `In about ${distance}, ${turn}${road}${speed == null ? '' : `; speed is ${Math.round(speed)} km/h`}.`
}

export function liveLocationTools(): Tool[] {
  return [{
    spec: { name: 'location_live_read', description: 'Read recent live location points pushed by a linked phone. Without since, returns the latest point.', schema: schema([], { since: str('ISO timestamp; return points after this time'), device: str('Optional device id') }) },
    run: async input => {
      const found = readLiveLocations(typeof input['since'] === 'string' ? input['since'] : undefined, typeof input['device'] === 'string' ? input['device'] : undefined)
      return JSON.stringify(input['since'] ? found : (found.at(-1) ?? null))
    },
  }, {
    spec: { name: 'nav_status', description: 'Get distance, ETA and next turn from the latest live phone location. Uses public OSRM and, for names, Nominatim; coordinates are sent to those services.', schema: schema(['destination'], { destination: str('Place name or latitude,longitude'), device: str('Optional device id') }) },
    run: async input => {
      const point = readLiveLocations(undefined, typeof input['device'] === 'string' ? input['device'] : undefined).at(-1)
      if (!point || Date.now() - Date.parse(point.timestamp) > 30_000) throw new Error('No recent live location. Start the stream and wait for a fresh point.')
      const dest = typeof input['destination'] === 'string' ? input['destination'].trim() : ''
      if (!dest || dest.length > 256) throw new Error('Destination is required and must be at most 256 characters.')
      const coords = dest.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/)
      let lat: number, lng: number
      if (coords) { lat = Number(coords[1]); lng = Number(coords[2]) }
      else {
        const url = new URL('https://nominatim.openstreetmap.org/search')
        url.searchParams.set('q', dest); url.searchParams.set('format', 'jsonv2'); url.searchParams.set('limit', '1')
        const response = await fetch(url, { headers: { 'User-Agent': 'AgentApp/1.0' }, signal: AbortSignal.timeout(10_000) })
        if (!response.ok) throw new Error(`Place lookup failed (${response.status}).`)
        const places = await response.json() as { lat: string; lon: string }[]
        if (!places[0]) throw new Error('Destination not found; supply latitude,longitude.')
        lat = Number(places[0].lat); lng = Number(places[0].lon)
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Error('Invalid destination coordinates.')
      const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${point.lng},${point.lat};${lng},${lat}?steps=true&overview=false`, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`Routing failed (${response.status}).`)
      const data = await response.json() as any
      const route = data.routes?.[0]
      if (data.code !== 'Ok' || !route) throw new Error('No route found.')
      const steps = route.legs?.flatMap((leg: any) => leg.steps ?? []) ?? []
      const current = steps[0], next = steps[1] ?? steps[0]
      const nextTurn = next ? { type: next.maneuver?.type, modifier: next.maneuver?.modifier, road: next.name, distance_m: current?.distance ?? 0 } : null
      const instruction = nextTurn ? sentence({ distance: nextTurn.distance_m, maneuver: next.maneuver, name: next.name }, point.speed_kmh) : 'Continue to your destination.'
      return JSON.stringify({ location: point, destination: { query: dest, lat, lng }, distance_m: route.distance, eta_seconds: route.duration, eta_basis: 'OSRM driving estimate without live traffic', next_turn: nextTurn, instruction, source: 'OSRM' })
    },
  }]
}
