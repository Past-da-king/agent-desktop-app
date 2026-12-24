/** A device taken out on another node loses its open link here once that row change arrives. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { hashPass, newPass } from '../src/main/devices/passes'
import { HandlerRegistry } from '../src/main/devices/registry'
import { DevicesService } from '../src/main/devices/service'
import { connectRpc } from './devices-client'
import { facts } from './devices-host'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done()
})

it('closes the open link of a device removed elsewhere', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-removed-'))
  const store = new Store(join(dir, 'agent.db'))
  const secrets = new Map<string, string>()
  const service = new DevicesService({
    userData: dir,
    store,
    secrets: { get: (n) => secrets.get(n) ?? null, set: (n, v) => void secrets.set(n, v), delete: (n) => void secrets.delete(n) },
    registry: new HandlerRegistry(),
    appVersion: '1.0.0',
    nodeName: () => 'Server',
    platform: 'linux',
    ready: () => true,
    busy: () => false,
    rendererDir: join(dir, 'none'),
    emitWindow: () => undefined,
    kind: 'server',
  })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => service.stop())
  await service.start()
  let status = service.status()
  for (let attempt = 0; attempt < 5 && !status.running; attempt += 1) {
    await service.configure({ listen: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 30000) })
    status = await service.setEnabled(true)
  }

  const id = 'dev_phone_one'
  const pass = newPass()
  service.passTable().set(id, hashPass(pass))
  const row = { id, name: 'Phone', kind: 'phone' as const, platform: 'ios' as const, roles: ['screen' as const], priority: 0, urls: [], fp: '', facts: {} as never, pairedAt: 1, lastSeen: 1, revoked: false }
  await store.upsert('device', row)
  await new Promise((resolve) => setTimeout(resolve, 100))
  const client = await connectRpc(`https://127.0.0.1:${status.port}`, status.fp, pass, facts('Phone', { kind: 'phone', platform: 'ios' }))
  cleanups.push(() => client.close())

  // The row as replication would write it: the service's own revoke() is not called here.
  await store.upsert('device', { id, revoked: true })
  const code = await Promise.race([client.closed, new Promise<number>((resolve) => setTimeout(() => resolve(0), 2000))])
  expect(code).toBe(4003)
})
