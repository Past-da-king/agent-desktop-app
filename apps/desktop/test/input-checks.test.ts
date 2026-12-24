import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { HandlerRegistry } from '../src/main/devices/registry'
import { DevicesService } from '../src/main/devices/service'
import { addressAllowed } from '../src/main/tools/core'
import { fileTools } from '../src/main/tools/files'
import { readsBySlug } from '../src/shared/miniapps'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done()
})

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-checks-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('mini-app app actions', () => {
  it('counts a changing action as a change even when its name holds a read word', () => {
    for (const slug of ['CLICKUP_DELETE_LIST', 'MAILCHIMP_ADD_MEMBER_TO_LIST', 'GMAIL_MARK_AS_READ']) expect(readsBySlug(slug), slug).toBe(false)
    for (const slug of ['GMAIL_FETCH_EMAILS', 'GOOGLECALENDAR_EVENTS_LIST', 'LINKEDIN_GET_POSTS']) expect(readsBySlug(slug), slug).toBe(true)
  })
})

describe('web addresses', () => {
  it('judges an IPv4 address written in hex the same as the dotted one', () => {
    expect(addressAllowed('::ffff:a00:1')).toBe(false)
    expect(addressAllowed('::ffff:c0a8:101')).toBe(false)
    expect(addressAllowed('::ffff:7f00:1', false)).toBe(false)
    expect(addressAllowed('::ffff:808:808')).toBe(true)
  })
})

describe('writing inside a granted folder', () => {
  it.skipIf(process.platform === 'win32')('asks when a link there points outside, even at a file not made yet', async () => {
    const dir = folder()
    mkdirSync(join(dir, 'granted'))
    mkdirSync(join(dir, 'outside'))
    symlinkSync('../outside/new.txt', join(dir, 'granted', 'later.txt'))
    const asked: string[] = []
    const tool = fileTools({ settings: { get: () => ({ grantedFolders: [join(dir, 'granted')], shell: 'ask' }) as never } }).find((each) => each.spec.name === 'files_write')!
    await tool.run({ path: join(dir, 'granted', 'later.txt'), content: 'x' }, { signal: new AbortController().signal, approve: async (summary: string) => (asked.push(summary), false) } as never)
    expect(asked).toEqual([`Write to ${join(dir, 'outside', 'new.txt')}`])
    expect(existsSync(join(dir, 'outside', 'new.txt'))).toBe(false)
  })
})

describe('files a device may fetch', () => {
  it('serves the file a chat names, not one whose path is only part of that name', async () => {
    const dir = folder()
    const store = new Store(join(dir, 'agent.db'))
    cleanups.push(() => store.close())
    const service = new DevicesService({
      userData: join(dir, 'data'),
      store,
      secrets: { get: () => null, set: () => undefined, delete: () => undefined },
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
    for (const name of ['notes', 'notes.old', 'shared.txt', 'end.txt']) writeFileSync(join(dir, name), name)
    await store.upsert('chat_item', { kind: 'agent', text: `Saved ${join(dir, 'notes.old')}\n${join(dir, 'shared.txt')}\nand ${join(dir, 'end.txt')}.`, meta: '' })
    expect(await service.fileAllowed(join(dir, 'notes'))).toBeNull()
    expect(await service.fileAllowed(join(dir, 'notes.old'))).toBe(join(dir, 'notes.old'))
    expect(await service.fileAllowed(join(dir, 'shared.txt'))).toBe(join(dir, 'shared.txt'))
    expect(await service.fileAllowed(join(dir, 'end.txt'))).toBe(join(dir, 'end.txt'))
    expect(await service.fileAllowed('package.json')).toBeNull()
  })
})
