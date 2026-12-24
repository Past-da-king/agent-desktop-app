/** The transfer routes follow this node's "files" share switch. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { registerDevicesSync } from '../src/main/devices/sync'
import { startTestHost } from './devices-host'

const cleanups: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done()
})

async function pull(shared: string[]): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-share-'))
  const store = new Store(join(dir, 'agent.db'))
  const host = await startTestHost('dev_server')
  host.passes.set('node-pass', { deviceId: 'dev_other', node: true })
  const data = new Map<string, string>()
  const sync = registerDevicesSync(host, {
    store,
    pass: () => null,
    bundle: {
      settings: () => ({}) as never,
      applySettings: () => undefined,
      secrets: { get: (n: string) => data.get(n) ?? null, set: (n: string, v: string) => void data.set(n, v), delete: (n: string) => void data.delete(n) },
    } as never,
    noteBack: () => undefined,
    lent: {
      catalogue: () => shared.map((name) => ({ name, description: '', params: {}, group: 'files', readOnly: true })),
      run: async () => ({ ok: true, value: null }),
      servingTo: () => null,
    },
  } as never)
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => host.close(), () => sync.stop())
  const file = join(dir, 'note.txt')
  writeFileSync(file, 'hello')
  const answer = await fetch(`${host.url}/v1/file-link/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer node-pass', 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'dev_server', tool: 'transfer_serve', args: { path: file, index: 0 } }),
  })
  return answer.status
}

it('serves a chunk while files are shared', async () => {
  expect(await pull(['transfer_serve'])).toBe(200)
})

it('refuses once files are switched off', async () => {
  expect(await pull([])).toBe(400)
})
