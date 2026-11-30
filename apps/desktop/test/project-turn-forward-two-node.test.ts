import { afterEach, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { TurnLeases } from '../src/main/runtime/turns'
import { forwardProjectTurnEnd } from '../src/main/runtime/project-turn-forward'

const stores: Store[] = []
const leases: TurnLeases[] = []
afterEach(() => { for (const lease of leases.splice(0)) lease.stop(); for (const store of stores.splice(0)) store.close() })
it('replicates a claim between nodes and only the lease owner forwards', async () => {
  const a = new Store(':memory:'); const b = new Store(':memory:'); stores.push(a, b)
  const first = new TurnLeases({ store: a, selfId: () => 'a', resumeTurn: () => undefined, resumeJob: () => undefined })
  const second = new TurnLeases({ store: b, selfId: () => 'b', resumeTurn: () => undefined, resumeJob: () => undefined })
  leases.push(first, second)
  await a.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
  const turn = first.begin({ id: 'turn-1', kind: 'turn', chatId: 'pc123456', messageId: 'm1', prompt: 'go' })
  await first.settled()
  await b.applyRemote(await a.localChanges(null))
  const deliveries: string[] = []
  const run = (store: Store, lease: TurnLeases) => forwardProjectTurnEnd({
    store, chat: 'pc123456', turn, state: 'finished', text: 'Done.', alreadySent: [],
    claimReplicated: () => lease.claimProjectForward(turn, 'pc123456'),
    deliver: async (text: string) => { deliveries.push(text) },
  })
  await run(b, second)
  await run(a, first)
  await b.applyRemote(await a.localChanges(null))
  await run(b, second)
  expect(deliveries).toHaveLength(1)
  expect(await b.get('turn_lease', turn)).toMatchObject({ projectForwarded: true })
})

it('releases a failed claim and retries under the same lease', async () => {
  const store = new Store(':memory:'); stores.push(store)
  const lease = new TurnLeases({ store, selfId: () => 'a', resumeTurn: () => undefined, resumeJob: () => undefined }); leases.push(lease)
  await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
  const turn = lease.begin({ id: 'turn-1', kind: 'turn', chatId: 'pc123456', messageId: 'm1', prompt: 'go' })
  await lease.settled()
  const input = { store, chat: 'pc123456', turn, state: 'finished' as const, text: 'Done.', alreadySent: [],
    claimReplicated: () => lease.claimProjectForward(turn, 'pc123456'),
    releaseReplicated: () => lease.releaseProjectForward(turn, 'pc123456') }
  await expect(forwardProjectTurnEnd({ ...input, deliver: async () => { throw new Error('delivery failed') } })).rejects.toThrow()
  const sent: string[] = []
  await forwardProjectTurnEnd({ ...input, deliver: async (text) => { sent.push(text) } })
  expect(sent).toHaveLength(1)
})
