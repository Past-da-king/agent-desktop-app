import { schema, str, int, type Tool } from '@agent/core'

export interface LivePoint {
  device: string
  event_id?: string
  lat: number
  lng: number
  accuracy_m: number | null
  speed_kmh: number | null
  bearing: number | null
  timestamp: string
}

const points: LivePoint[] = []
const seen = new Map<string, LivePoint>()
const MAX_POINTS = 15000
const MAX_AGE_MS = 3 * 60 * 60 * 1000
const previousRoutes = new Map<string, { line: number[][]; at: number }>()

/** Accept positions only from the authenticated device identity supplied by the RPC server. */
export function acceptLiveLocation(device: string, value: unknown, now = Date.now()): LivePoint {
  if (!device || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid location')
  const p = value as Record<string, unknown>
  const eventId = p['event_id']
  if (eventId !== undefined && (typeof eventId !== 'string' || eventId.length === 0 || eventId.length > 100)) throw new Error('Invalid event id')
  const key = typeof eventId === 'string' ? `${device}:${eventId}` : null
  const previous = key === null ? undefined : seen.get(key)
  if (previous) return previous
  const lat = p['lat'], lng = p['lng']
  const time = typeof p['timestamp'] === 'string' ? Date.parse(p['timestamp']) : NaN
  const validOptional = (v: unknown) => v == null || (typeof v === 'number' && Number.isFinite(v))
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90 || typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180 || !Number.isFinite(time) || time > now + 60_000 || time < now - MAX_AGE_MS || !validOptional(p['accuracy_m']) || !validOptional(p['speed_kmh']) || !validOptional(p['bearing'])) throw new Error('Invalid location')
  const result: LivePoint = { device, lat, lng, accuracy_m: (p['accuracy_m'] as number | null) ?? null, speed_kmh: (p['speed_kmh'] as number | null) ?? null, bearing: (p['bearing'] as number | null) ?? null, timestamp: new Date(time).toISOString() }
  if (typeof eventId === 'string') result.event_id = eventId
  points.push(result)
  if (key !== null) seen.set(key, result)
  while (points.length > MAX_POINTS || (points.length > 0 && Date.parse(points[0]!.timestamp) < now - MAX_AGE_MS)) {
    const expired = points.shift()!
    if (expired.event_id) seen.delete(`${expired.device}:${expired.event_id}`)
  }
  return result
}

export function readLiveLocations(since?: string, device?: string): LivePoint[] {
  const after = since ? Date.parse(since) : -Infinity
  if (Number.isNaN(after)) throw new Error('since must be an ISO timestamp')
  const cutoff = Math.max(after, Date.now() - MAX_AGE_MS)
  return points.filter(p => Date.parse(p.timestamp) > cutoff && (!device || p.device === device)).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
}

/** Distance from a point to the nearest segment of the previous route, in metres. */
export function routeDistance(point: LivePoint, line: number[][]): number {
  const scaleY = 111_195
  const scaleX = scaleY * Math.cos(point.lat * Math.PI / 180)
  let nearest = Infinity
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!, b = line[i]!
    const ax = (a[0]! - point.lng) * scaleX, ay = (a[1]! - point.lat) * scaleY
    const bx = (b[0]! - point.lng) * scaleX, by = (b[1]! - point.lat) * scaleY
    const dx = bx - ax, dy = by - ay
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
    nearest = Math.min(nearest, Math.hypot(ax + t * dx, ay + t * dy))
  }
  return nearest
}

function distanceWords(m: number): string {
  return m < 1000 ? `${Math.max(0, Math.round(m / 10) * 10)} metres` : `${(m / 1000).toFixed(1)} kilometres`
}
function sentence(step: any, remaining: number, mode: string, speed: number | null, reroute: boolean, destination: string): string {
  const modifier = step.maneuver?.modifier
  const turn = step.maneuver?.type === 'arrive' ? 'you will arrive' : !modifier || modifier === 'straight' ? 'continue straight' : modifier === 'uturn' ? 'turn back' : modifier.startsWith('slight ') ? `bear ${modifier.slice(7)}` : `turn ${modifier}`
  const road = step.name ? ` onto ${step.name}` : ''
  const speedText = speed == null ? '' : ` Your ${mode === 'walking' ? 'pace' : 'speed'} is ${Math.round(speed)} kilometres per hour.`
  const prefix = reroute ? 'You are off route, rerouting. ' : ''
  return `${prefix}In about ${distanceWords(step.distance)}, ${turn}${road}, then it is ${distanceWords(remaining)} to ${destination}.${speedText}`
}

export function liveLocationTools(): Tool[] {
  return [{
    spec: { name: 'location_live_read', description: 'Read recent live location points pushed by a linked phone. Without since, returns the latest point.', schema: schema([], { since: str('ISO timestamp; return points after this time'), device: str('Optional device id'), limit: int('Maximum points per page, default 100 and maximum 500') }) },
    run: async input => {
      const found = readLiveLocations(typeof input['since'] === 'string' ? input['since'] : undefined, typeof input['device'] === 'string' ? input['device'] : undefined)
      if (!input['since']) return JSON.stringify(found.at(-1) ?? null)
      const limit = typeof input['limit'] === 'number' && Number.isFinite(input['limit']) ? Math.max(1, Math.min(500, Math.floor(input['limit']))) : 100
      let end = Math.min(limit, found.length)
      while (end < found.length && found[end]?.timestamp === found[end - 1]?.timestamp) end++
      const page = found.slice(0, end)
      return JSON.stringify({ points: page, more: end < found.length, next_since: page.at(-1)?.timestamp ?? null })
    },
  }, {
    spec: { name: 'nav_status', description: 'Get walking (default) or driving distance, ETA and next turn from the latest live location. Reroutes when off the previous route. Uses public OSM routing and Nominatim; coordinates are sent to those services.', schema: schema(['destination'], { destination: str('Place name or latitude,longitude'), mode: str('walking (default) or driving'), device: str('Optional device id') }) },
    run: async input => {
      const point = readLiveLocations(undefined, typeof input['device'] === 'string' ? input['device'] : undefined).at(-1)
      if (!point || Date.now() - Date.parse(point.timestamp) > 30_000) throw new Error('No recent live location. Start the stream and wait for a fresh point.')
      const mode = typeof input['mode'] === 'string' ? input['mode'].trim().toLowerCase() : 'walking'
      if (mode !== 'walking' && mode !== 'driving') throw new Error('Mode must be walking or driving.')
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
      const key = `${point.device}:${mode}:${lat},${lng}`
      const saved = previousRoutes.get(key)
      const previous = saved && Date.now() - saved.at < MAX_AGE_MS ? saved.line : undefined
      const distanceFromPrevious = previous ? routeDistance(point, previous) : null
      const router = mode === 'walking' ? 'https://routing.openstreetmap.de/routed-foot/route/v1/foot' : 'https://router.project-osrm.org/route/v1/driving'
      const response = await fetch(`${router}/${point.lng},${point.lat};${lng},${lat}?steps=true&overview=full&geometries=geojson`, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`Routing failed (${response.status}).`)
      const data = await response.json() as any
      const route = data.routes?.[0]
      if (data.code !== 'Ok' || !route) throw new Error('No route found.')
      const geometry = route.geometry?.coordinates
      const distanceFromRoute = distanceFromPrevious ?? (Array.isArray(geometry) && geometry.length > 1 ? routeDistance(point, geometry) : null)
      const offRoute = distanceFromRoute !== null && distanceFromRoute > 40
      if (Array.isArray(geometry) && geometry.length > 1) {
        previousRoutes.set(key, { line: geometry, at: Date.now() })
        if (previousRoutes.size > 100) previousRoutes.delete(previousRoutes.keys().next().value!)
      }
      const steps = route.legs?.flatMap((leg: any) => leg.steps ?? []) ?? []
      const current = steps[0], next = steps[1] ?? steps[0]
      const nextTurn = next ? { type: next.maneuver?.type, modifier: next.maneuver?.modifier, road: next.name, distance_m: current?.distance ?? 0 } : null
      const instruction = nextTurn ? sentence({ distance: nextTurn.distance_m, maneuver: next.maneuver, name: next.name }, Math.max(0, route.distance - nextTurn.distance_m), mode, point.speed_kmh, offRoute, dest) : 'Continue to your destination.'
      return JSON.stringify({ location: point, destination: { query: dest, lat, lng }, mode, pace_kmh: point.speed_kmh, distance_m: route.distance, eta_seconds: route.duration, walking_time_seconds: mode === 'walking' ? route.duration : null, eta_basis: mode === 'walking' ? 'OSRM foot routing estimate' : 'OSRM driving estimate without live traffic', off_route: offRoute, distance_from_route_m: distanceFromRoute, next_turn: nextTurn, instruction, source: mode === 'walking' ? 'OpenStreetMap foot router' : 'OSRM public router' })
    },
  }]
}
