import { readLiveLocations } from '../main/devices/live-location'
import type { DeviceToolHub } from '../main/devices/device-tools'
import type { HandlerTable } from './runtime'

export const LOCATION_CONTROL = {
  start: 'agent:location.start',
  read: 'agent:location.read',
  stop: 'agent:location.stop',
} as const

/** Local owner-only control socket entry points; never registered on the network RPC server. */
export function registerLocationControl(ipc: HandlerTable, getHub: () => DeviceToolHub | null): void {
  async function call(target: unknown, tool: 'location_live_start' | 'location_live_stop', args: Record<string, unknown> = {}) {
    if (typeof target !== 'string' || target.trim() === '') throw new Error('A device name or id is required.')
    const hub = getHub()
    if (!hub) throw new Error('Devices is off.')
    const list = await hub.list()
    const matches = list.filter(d => d.id === target || d.name.toLowerCase() === target.toLowerCase())
    if (matches.length !== 1 || !matches[0]!.online || !matches[0]!.tools.includes(tool)) throw new Error('The requested device is offline, ambiguous or does not offer this tool.')
    const result = await hub.call(matches[0]!.id, tool, args as never)
    if (result.state !== 'done' || !result.ok) throw new Error(result.text)
    return { device: matches[0]!.id, text: result.text }
  }
  ipc.handle(LOCATION_CONTROL.start, (_e, target, args) => call(target, 'location_live_start', args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}))
  ipc.handle(LOCATION_CONTROL.stop, (_e, target) => call(target, 'location_live_stop'))
  ipc.handle(LOCATION_CONTROL.read, (_e, device, since) => {
    if (typeof device !== 'string' || !device) throw new Error('A device id is required.')
    return readLiveLocations(typeof since === 'string' ? since : undefined, device)
  })
}
