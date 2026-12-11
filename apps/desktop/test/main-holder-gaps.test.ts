/**
 * The gaps around the main chat's holder (8 Dec 2026 audit): a holder stuck in one long turn kept every message of his
 * for hours (6 Dec: a PC turn 14:14 to 23:16, three messages waited 7 to 9 h); the take-back timer lived only in memory;
 * a message was marked taken before its turn existed (and dropped without a word while the app quit); his files went
 * around the holder and moved the main chat; a helper's or a routine's turn moved it too; and a turn that ended
 * between two pulls never said it ended.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, MAIN_CHAT, type Attachment, type ChatItem, type JobRow, type Settings, type TurnLeaseRow } from '@agent/core'

import { Store } from '../src/main/db'
import { MAIN_STUCK_MS, MAIN_TAKE_BACK_MS, handleMainPost, makeMainRoute, pickMainHolder, tellTurnEnd, waitingSince } from '../src/main/devices/offload-wire'
import type { CliHost, CliTurnRequest } from '../src/main/runtime/cli-host'
import { Offload, deadlineOf, type MsgRow } from '../src/main/runtime/offload'
import { Runner, type MainRoute } from '../src/main/runtime/runner'
import { TurnLeases } from '../src/main/runtime/turns'
import { buildToolset } from '../src/main/runtime/toolset'
import { secretsView, settingsView } from './support'

const stores: Store[] = []
const stops: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  for (const store of stores.splice(0)) store.close()
})

interface Posted {
  chat: string
  rowId: string
  text: string
  attachments: Attachment[]
  from: string
}

/** One brain ('pc') with a store, its Offload, a fake runner and a hand-moved clock. */
async function brain(options: { serverReady?: boolean; taken?: boolean; holds?: Set<string> } = {}) {
  let clock = 1_800_000_000_000
  const store = new Store(':memory:', () => clock)
  stores.push(store)
  for (const [id, rank] of [['pc', 0], ['server', 1]] as const) {
    await store.upsert('device', { id, name: id, kind: 'desktop', platform: 'linux', roles: ['brain'], priority: rank, urls: [], fp: '', facts: {}, pairedAt: 1, lastSeen: 0, revoked: false } as never)
  }
  const offload = new Offload({
    store,
    selfId: () => 'pc',
    isSelf: (id) => id === 'pc',
    reachable: () => options.serverReady !== false,
    capacity: () => ({ name: 'pc', kind: 'desktop', accounts: ['plan'], cap: 4, active: 0, browser: false, mainPost: true }),
    mode: () => 'best',
    handle: async () => true,
    now: () => clock,
  })
  const beatServer = async (): Promise<void> => {
    await store.upsert('job', { id: 'node-server', kind: 'node', device: 'server', from: 'server', status: 'on', info: JSON.stringify({ name: 'server', kind: 'server', accounts: ['plan'], cap: 4, active: 0, browser: false, mainPost: true }), at: clock })
  }
  if (options.serverReady !== false) await beatServer()
  const posted: Posted[] = []
  const withdrawn: string[] = []
  const holds = options.holds ?? new Set<string>()
  const runner = {
    runPosted: async (chat: string, rowId: string, text: string, attachments: Attachment[] = [], from = '') => {
      posted.push({ chat, rowId, text, attachments, from })
      return options.taken !== false
    },
    holdsWaiting: (_chat: string, itemId: string) => holds.has(itemId),
    withdraw: (_chat: string, itemId: string) => {
      withdrawn.push(itemId)
      return holds.delete(itemId)
    },
  }
  const route = makeMainRoute({ store, offload, selfId: () => 'pc', isSelf: (id) => id === 'pc', now: () => clock, runner: () => runner, selfName: () => 'PC', sweepMs: 0 })
  stops.push(() => route.stop())
  return {
    store,
    offload,
    route,
    posted,
    withdrawn,
    beatServer,
    tick: (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
}

const meta = (row: ChatItem | null): Record<string, unknown> => JSON.parse(row?.meta ?? '{}') as Record<string, unknown>
const job = async (store: Store, id: string): Promise<MsgRow> => (await store.get('job', id)) as MsgRow

describe('the main chat holder', () => {
  it('passes over a holder that is stuck: the next brain in order, and the order as it is when every brain is', () => {
    const isSelf = (id: string): boolean => id === 'pc'
    const base = { lastLease: { brainId: 'server', at: 1_000 }, now: 2_000, order: ['pc', 'server'], isSelf, ready: () => true }
    expect(pickMainHolder(base)).toBe('server')
    expect(pickMainHolder({ ...base, avoid: (id) => id === 'server' })).toBe('pc')
    expect(pickMainHolder({ ...base, avoid: () => true })).toBe('pc')
  })

  it('keeps the take-back deadline in the message row, so a restart still takes back a message nobody took', async () => {
    const pc = await brain()
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'are you there?', meta: JSON.stringify({ own: true, answeredOn: 'server' }) })
    await pc.route.post('server', row.id, 'are you there?')
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    expect(sent).toBeDefined()
    expect(deadlineOf(sent as JobRow)).toBe(pc.now() + MAIN_TAKE_BACK_MS)
    // The app restarts before the deadline: the in-memory timer is gone with it.
    pc.route.stop()
    const again = makeMainRoute({ store: pc.store, offload: pc.offload, selfId: () => 'pc', isSelf: (id) => id === 'pc', now: pc.now, runner: () => ({ runPosted: async (chat, rowId, text) => (pc.posted.push({ chat, rowId, text, attachments: [], from: '' }), true) }), sweepMs: 0 })
    stops.push(() => again.stop())
    await again.sweep()
    expect(pc.posted).toHaveLength(0)
    pc.tick(MAIN_TAKE_BACK_MS + 5_000)
    await again.sweep()
    expect(pc.posted.map((each) => each.rowId)).toEqual([row.id])
    expect((await job(pc.store, sent!.id)).info).toBe('taken back')
    // Never twice.
    await again.sweep()
    expect(pc.posted).toHaveLength(1)
  })

  it('a take-back while this brain quits leaves the message waiting, not lost', async () => {
    const pc = await brain({ taken: false })
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'hello', meta: '{}' })
    await pc.route.post('server', row.id, 'hello')
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    pc.tick(MAIN_TAKE_BACK_MS + 5_000)
    await pc.route.sweep()
    expect(pc.posted).toHaveLength(1)
    expect((await job(pc.store, sent!.id)).status).toBe('sent')
  })

  it('the holder refuses a message past its deadline while its sender runs, and the sender answers it at once', async () => {
    const pc = await brain()
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'late one', meta: '{}' })
    await pc.route.post('server', row.id, 'late one')
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    const ran: string[] = []
    const holderRunner = { runPosted: async (_c: string, id: string) => (ran.push(id), true) }
    const refused: string[] = []
    const late = (up: boolean) => ({ now: () => pc.now() + MAIN_TAKE_BACK_MS + 1, senderUp: async () => up, refuse: async (id: string) => void refused.push(id) })
    expect(await handleMainPost(sent as JobRow, holderRunner, undefined, late(true))).toBe(true)
    expect(ran).toEqual([])
    expect(refused).toEqual([sent!.id])
    // The sender has gone quiet: only the holder can answer it now.
    expect(await handleMainPost(sent as JobRow, holderRunner, undefined, late(false))).toBe(true)
    expect(ran).toEqual([row.id])
    // Refused (marked expired and done by the holder), the sender takes it back on its next look, before any deadline.
    await pc.store.upsert('job', { id: sent!.id, status: 'done', info: 'expired' })
    await pc.route.sweep()
    expect(pc.posted.map((each) => each.rowId)).toEqual([row.id])
  })

  it('a message is marked taken only once its turn has it: a holder that cannot take it leaves it sent', async () => {
    const pc = await brain()
    const scanned = new Offload({
      store: pc.store,
      selfId: () => 'server',
      isSelf: (id) => id === 'server',
      reachable: () => true,
      capacity: () => ({ name: 'server', kind: 'server', accounts: ['plan'], cap: 4, active: 0, browser: false, mainPost: true }),
      mode: () => 'best',
      handle: async (msg) => handleMainPost(msg, { runPosted: async () => false }) ?? true,
      now: pc.now,
    })
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'hi', meta: '{}' })
    await pc.route.post('server', row.id, 'hi')
    await scanned.scan()
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    expect(sent?.status).toBe('sent')
  })

  it('carries his files to the holder, with the name of the computer they are on', async () => {
    const pc = await brain()
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'look', meta: '{}' })
    const file: Attachment = { path: '/home/pc/attachments/a.png', name: 'a.png', mime: 'image/png' }
    await pc.route.post('server', row.id, 'look', [file])
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    const got: Posted[] = []
    const holder = { runPosted: async (chat: string, rowId: string, text: string, attachments: Attachment[] = [], from = '') => (got.push({ chat, rowId, text, attachments, from }), true) }
    expect(await handleMainPost(sent as JobRow, holder)).toBe(true)
    expect(got[0]?.attachments).toEqual([file])
    expect(got[0]?.from).toBe('PC')
  })

  it('a turn that sits on his message for ten minutes loses it: taken back and answered by a brain that works', async () => {
    const pc = await brain()
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'what about the invoice?', meta: JSON.stringify({ own: true, answeredOn: 'server' }) })
    await pc.route.post('server', row.id, 'what about the invoice?')
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    // The server took it (done) and joined it to its running turn, which never reached a next step.
    await pc.store.upsert('job', { id: sent!.id, status: 'done', at: pc.now() })
    await pc.store.upsert('chat_item', { id: row.id, kind: 'user', text: row.text, meta: JSON.stringify({ ...meta(row), queued: true, delivered: false }) })
    pc.tick(MAIN_STUCK_MS - 60_000)
    await pc.beatServer()
    await pc.route.sweep()
    expect(pc.posted).toHaveLength(0)
    pc.tick(2 * 60_000)
    await pc.beatServer()
    await pc.route.sweep()
    // Answered here (the stuck server is passed over), and the row says so, so the server drops it from its list.
    expect(pc.posted.map((each) => each.rowId)).toEqual([row.id])
    const after = meta(await pc.store.get('chat_item', row.id))
    expect(after).toMatchObject({ route: 'taken', delivered: '', takenBack: 'server', answeredOn: 'pc' })
    expect(waitingSince(await pc.store.get('chat_item', row.id) as ChatItem)).toBeNull()
    // His next message does not go to the stuck server either.
    expect(await pc.route.holder()).toBeNull()
    // And it is taken back once only.
    await pc.route.sweep()
    expect(pc.posted).toHaveLength(1)
  })

  it('stuck here: the waiting message leaves this turn and goes to the other brain', async () => {
    const holds = new Set<string>()
    const pc = await brain({ holds })
    const row = await pc.store.upsert('chat_item', { kind: 'user', text: 'are you stuck?', meta: JSON.stringify({ own: true, route: 'join', delivered: false }) })
    holds.add(row.id)
    pc.tick(MAIN_STUCK_MS + 1_000)
    await pc.beatServer()
    await pc.route.sweep()
    expect(pc.withdrawn).toEqual([row.id])
    const [sent] = await pc.offload.sentBySelf('post', MAIN_CHAT)
    expect(sent).toMatchObject({ device: 'server', item: row.id })
    expect(sent?.text).toContain('are you stuck?')
    expect(meta(await pc.store.get('chat_item', row.id))).toMatchObject({ route: 'taken', takenBack: 'pc', answeredOn: 'server' })
  })

  it('the stuck brain drops the message from its waiting list when the row says another brain took it', async () => {
    const holds = new Set<string>(['m1'])
    const pc = await brain({ holds })
    pc.route.noteRow({ id: 'm1', kind: 'user', text: 'x', meta: JSON.stringify({ route: 'taken', takenBack: 'pc', answeredOn: 'server' }), createdAt: 1 } as ChatItem)
    expect(pc.withdrawn).toEqual(['m1'])
    expect(holds.size).toBe(0)
  })

  it('only a turn answering his own message moves the main chat to another brain', async () => {
    const pc = await brain()
    const lease = (id: string, messageId: string, brainId: string): TurnLeaseRow =>
      ({ id, kind: 'turn', chatId: MAIN_CHAT, messageId, brainId, status: 'running', attempt: 1, heartbeatAt: pc.now(), startedAt: pc.now(), prompt: '', createdAt: 0 }) as TurnLeaseRow
    const helperRow = await pc.store.upsert('chat_item', { kind: 'user', text: 'result', meta: JSON.stringify({ via: { from: 'helper', id: 'h1', name: 'Helper', chat: 'main' } }) })
    pc.route.noteLease(lease('l1', helperRow.id, 'server'))
    pc.route.noteLease(lease('l0', '', 'server'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Nobody answered him yet: the answer order (this PC first).
    expect(await pc.route.holder()).toBeNull()
    const his = await pc.store.upsert('chat_item', { kind: 'user', text: 'mine', meta: JSON.stringify({ own: true }) })
    pc.tick(1_000)
    pc.route.noteLease(lease('l2', his.id, 'server'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await pc.route.holder()).toBe('server')
  })
})

describe('a turn that ended elsewhere', () => {
  const ended = (at: number): TurnLeaseRow => ({ id: 'lease-1', kind: 'turn', chatId: MAIN_CHAT, messageId: 'm', brainId: 'server', status: 'done', attempt: 1, heartbeatAt: at, startedAt: at - 5_000, prompt: '', createdAt: 0 }) as TurnLeaseRow

  it('says so even when it was never seen running here, once, and not while this brain runs the chat', () => {
    const told = new Set<string>()
    const now = 1_000_000_000
    expect(tellTurnEnd({ lease: ended(now - 1_000), had: false, told, now, runningHere: false })).toBe(true)
    expect(tellTurnEnd({ lease: ended(now - 1_000), had: false, told, now, runningHere: false })).toBe(false)
    expect(tellTurnEnd({ lease: { ...ended(now - 1_000), id: 'lease-2' }, had: true, told, now, runningHere: true })).toBe(false)
    // An old lease arriving now is not news.
    expect(tellTurnEnd({ lease: { ...ended(now - 3_600_000), id: 'lease-3' }, had: false, told, now, runningHere: false })).toBe(false)
  })
})

describe('runPosted', () => {
  const PLAN: Partial<Settings> = { mode: 'subscription', cli: 'claude', notifications: false, onboarded: true }

  function runner(store: Store, turn: (request: CliTurnRequest) => Promise<{ text: string }>): Runner {
    const leases = new TurnLeases({ store, selfId: () => 'server', resumeTurn: () => undefined, resumeJob: () => undefined })
    const made = new Runner({
      store,
      settings: settingsView({ ...DEFAULT_SETTINGS, ...PLAN }),
      secrets: secretsView('k'),
      tools: buildToolset({ store }),
      providerFactory: () => null,
      timeZone: 'UTC',
      classifier: null,
      cli: { turn } as unknown as CliHost,
      devices: { leases },
      local: { get: (key) => store.localValue(key), set: (key, value) => store.setLocalValue(key, value) },
    })
    stops.push(() => made.dispose())
    return made
  }

  it('is taken once the turn holds its lease, long before the turn ends; false while quitting', async () => {
    const store = new Store(':memory:')
    stores.push(store)
    let finish: () => void = () => undefined
    const made = runner(store, async (request) => {
      await new Promise<void>((resolve) => (finish = resolve))
      await request.onEvent({ type: 'said', text: 'done' })
      return { text: 'done' }
    })
    const row = await store.upsert('chat_item', { kind: 'user', text: 'long job', meta: JSON.stringify({ own: true }) })
    expect(await made.runPosted(MAIN_CHAT, row.id, 'long job')).toBe(true)
    expect((await store.list('turn_lease')).some((lease) => lease.messageId === row.id && lease.status === 'running')).toBe(true)
    expect(made.state(MAIN_CHAT).running).toBe(true)
    finish()
    await made.dispose()
    expect(await made.runPosted(MAIN_CHAT, row.id, 'again')).toBe(false)
  })

  it('a message with files goes to the brain holding the main chat, files and all', async () => {
    const store = new Store(':memory:')
    stores.push(store)
    const made = runner(store, async () => ({ text: 'x' }))
    const sent: Array<{ to: string; attachments: Attachment[] | undefined }> = []
    const route: MainRoute = { holder: async () => 'pc', post: async (to, _row, _text, attachments) => void sent.push({ to, attachments }) }
    made.setMainRoute(route)
    const file: Attachment = { path: '/nowhere/note.txt', name: 'note.txt', mime: 'text/plain' }
    await made.send('see this', [file])
    expect(sent).toEqual([{ to: 'pc', attachments: [file] }])
    expect(made.state(MAIN_CHAT).running).toBe(false)
  })

  it("a helper's result goes to the brain holding the main chat too, so one main agent answers him (9 Dec 2026)", async () => {
    const store = new Store(':memory:')
    stores.push(store)
    let turns = 0
    const made = runner(store, async () => {
      turns++
      return { text: 'x' }
    })
    const sent: Array<{ to: string; row: string; text: string }> = []
    let holder: string | null = 'server'
    const route: MainRoute = { holder: async () => holder, post: async (to, row, text) => void sent.push({ to, row, text }) }
    made.setMainRoute(route)
    await made.deliver('Flat found on Umhlanga Ridge', MAIN_CHAT, { from: 'helper', id: 'h1', name: 'Flat watch', chat: '' })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe('server')
    expect(sent[0]!.text).toContain('Flat found on Umhlanga Ridge')
    const row = await store.get('chat_item', sent[0]!.row)
    const meta = JSON.parse(row!.meta) as Record<string, unknown>
    expect(meta['answeredOn']).toBe('server')
    expect(meta['visibility']).toBe('background')
    expect((meta['via'] as Record<string, unknown>)['from']).toBe('helper')
    expect(made.state(MAIN_CHAT).running).toBe(false)
    expect(turns).toBe(0)
    // This brain holds it: answered here, as before.
    holder = null
    await made.deliver('Second result', MAIN_CHAT, { from: 'helper', id: 'h2', name: 'Other', chat: '' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).toHaveLength(1)
    expect(turns).toBe(1)
  })
})
