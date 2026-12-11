/**
 * Replication, the bundle, device commands, shared device tools and turn-lease failover (devices/sync.ts) run while
 * Devices is switched on, on the node's own server (DevicesService). One place for the desktop app and the headless
 * node: both call attachDevicesSync once, after the service is made.
 *
 * Routes stay mounted for the life of the process (the server only answers while it listens); switching Devices off
 * stops replication and makes the app treat Devices as off (devicesState.sync = null), switching it on again starts
 * replication again.
 */
import { LinkHealer, setDevicesHealer } from './link-heal'
import type { DevicesService } from './service'
import { devicesProxy } from './socks'
import { devicesState, registerDevicesSync, type DevicesSync, type DevicesSyncDeps } from './sync'

export type AttachDeps = Omit<DevicesSyncDeps, 'pass'> & {
  /** A pass this node was given by pairing with another node, if any; else the node's own pass is used. */
  pairedPass?: () => string | null
}

export function attachDevicesSync(service: DevicesService, deps: AttachDeps): () => void {
  let sync: DevicesSync | null = null
  /**
   * A link that gets itself back (devices/link-heal.ts): a wake or a changed network tries every device at once and
   * says hello again with this node's addresses; a link that cannot be reached and a local overlay that looks wedged
   * gets the overlay restarted once, at most every few minutes.
   */
  const healer = new LinkHealer({
    ...(deps.log === undefined ? {} : { log: deps.log }),
    proxy: () => devicesProxy(),
    restartHelper: () => service.restartOverlayHelper(),
    reAdvertise: () => void service.reAdvertise().catch(() => undefined),
    resumeLinks: (reason) => devicesState.sync?.replicator.resumeAll(reason),
  })
  // The brains this node joined from their pairing links (service.join) are peers too, until their rows arrive.
  const extraPeers = (): ReturnType<NonNullable<AttachDeps['extraPeers']>> => {
    const given = deps.extraPeers?.() ?? []
    const joined = service.joinedPeers().filter((peer) => !given.some((other) => other.id === peer.id))
    // The WSL relay's local ways to a device go after the device's own addresses (mergePeers appends them).
    const relayed = service.relayPeers().filter((peer) => !given.some((other) => other.id === peer.id) && !joined.some((other) => other.id === peer.id))
    const merged = [...given, ...joined].map((peer) => {
      const relay = service.relayPeers().find((other) => other.id === peer.id)
      return relay === undefined ? peer : { ...peer, urls: [...peer.urls, ...relay.urls.filter((url) => !peer.urls.includes(url))] }
    })
    return [...merged, ...relayed]
  }
  const pass = (): string | null => {
    const paired = deps.pairedPass?.() ?? null
    return paired !== null && paired !== '' ? paired : service.ownPass()
  }
  const on = (): void => {
    if (sync === null) {
      const { pairedPass: _pairedPass, ...rest } = deps
      // The tools this node lends run the same way whether a command comes over its link or as a synced row.
      const lent = { catalogue: () => service.lentTools(), run: (command: unknown) => service.runTool(command), servingTo: () => service.servingTo() }
      sync = registerDevicesSync(service.host(), {
        ...rest,
        extraPeers,
        pass,
        lent,
        onLinkState: () => service.linksChanged(),
        onUnreachable: (peer, info) => healer.noteUnreachable({ peer: peer.name, reason: info.reason, sinceLastOk: info.sinceLastOk }),
      })
      healer.start()
      setDevicesHealer(healer)
    } else { sync.replicator.start(); sync.startTransfers() }
    devicesState.sync = sync
  }
  const off = (): void => {
    healer.stop()
    if (devicesState.sync !== null) setDevicesHealer(null)
    sync?.replicator.stop()
    sync?.stopTransfers()
    devicesState.sync = null
  }
  // Settings shows a device this node dials as linked while that link works, not only devices that dial in.
  service.setLinks(() => devicesState.sync?.replicator.status() ?? [])
  const unsubscribe = service.onSwitch((enabled) => (enabled ? on() : off()))
  if (service.isEnabled()) on()
  return () => {
    unsubscribe()
    healer.stop()
    setDevicesHealer(null)
    sync?.stop()
    sync = null
    devicesState.sync = null
  }
}
