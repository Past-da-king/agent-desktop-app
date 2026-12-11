import { afterEach, describe, expect, it } from 'vitest'

import { Store } from '../src/main/db'
import { Offload, type NodeCapacity } from '../src/main/runtime/offload'

/**
 * 11 Dec 2026: one sign-in, every linked device. The main chat must stay with a brain that can RUN the account the
 * chat is set to. A server with no Claude login used to be "ready" (it had some account), take the main chat, and
 * answer with "Claude is not signed in on this computer" while the computer that was signed in sat right there.
 */

const cleanups: Array<() => void> = []
afterEach(() => cleanups.splice(0).forEach((fn) => fn()))

function setup(mainAccount: () => string) {
  const store = new Store(':memory:')
  cleanups.push(() => store.close())
  const offload = new Offload({
    store,
    selfId: () => 'dev_self',
    isSelf: (id) => id === 'dev_self',
    reachable: () => true,
    capacity: () => ({ name: 'Self', kind: 'desktop', accounts: [], cap: 4, active: 0, browser: false }),
    mode: () => 'best',
    mainAccount,
    handle: async () => true,
  })
  return { store, offload }
}

/** Another brain's node row, exactly as its beat writes it. */
async function beat(store: Store, id: string, capacity: Partial<NodeCapacity>, at = Date.now()): Promise<void> {
  const value: NodeCapacity = { name: id, kind: 'desktop', accounts: ['claude-main'], cap: 4, active: 0, browser: false, mainPost: true, ...capacity }
  await store.upsert('job', { id: `node-${id}`, kind: 'node', device: id, from: id, status: 'on', info: JSON.stringify(value), at })
}

describe('a brain holds the main chat only when it can run the chat account', () => {
  it('the signed-in computer is ready for the plan account the chat uses, even with no API key there', async () => {
    const { store, offload } = setup(() => 'claude-main')
    await beat(store, 'dev_pc', { accounts: ['claude-main'] })
    await beat(store, 'dev_server', { accounts: ['deepseek'] })
    expect(await offload.mainReady('dev_pc')).toBe(true)
    expect(await offload.mainReady('dev_server')).toBe(false)
  })

  it('an account nobody can run is not made up: no brain is ready for it', async () => {
    const { store, offload } = setup(() => 'chatgpt-plan')
    await beat(store, 'dev_pc', { accounts: ['claude-main'] })
    await beat(store, 'dev_server', { accounts: ['deepseek'] })
    expect(await offload.mainReady('dev_pc')).toBe(false)
    expect(await offload.mainReady('dev_server')).toBe(false)
  })

  it('with no pick at all (older settings) any brain with an account is ready, as before', async () => {
    const { store, offload } = setup(() => '')
    await beat(store, 'dev_server', { accounts: ['deepseek'] })
    expect(await offload.mainReady('dev_server')).toBe(true)
  })

  it('a brain that stopped beating is not ready, whatever account it lists', async () => {
    const { store, offload } = setup(() => 'claude-main')
    await beat(store, 'dev_pc', { accounts: ['claude-main'] }, 1)
    expect(await offload.mainReady('dev_pc')).toBe(false)
  })
})
