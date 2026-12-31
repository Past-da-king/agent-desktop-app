/**
 * "Give to a helper" (31 Dec 2026): a message he wrote starts one normal helper with his exact words and files, and
 * that helper answers him in the same chat itself. The agent of that chat never gets a turn for it (`delivered` below
 * is everything any agent was told). Only his own tap does it; the same tap lands once.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, schema, type ChatItem, type LlmProvider, type Settings, type Tool } from '@agent/core'

import { sleep, waitFor } from '../../../packages/core/test/helpers'
import { Store } from '../src/main/db'
import { startReplyWake, REPLY_WAKE_EVENT, REPLY_WAKE_LIST } from '../src/main/devices/reply-wake'
import { roleMayCall } from '../src/main/devices/rpc-policy'
import { watchReplies } from '../src/main/runtime/reply-alerts'
import { HelperManager, labelFromHisWords, type HelperManagerDeps } from '../src/main/runtime/helpers'
import { TurnLeases } from '../src/main/runtime/turns'
import { requestFor } from '../src/main/runtime/request-source'
import { APP_ACTION_POLICY } from '../src/main/tools/app-actions'
import { RPC_ALLOWED } from '../src/shared/rpc-methods'
import { helperAnswerOf, toHelperOf } from '../src/shared/give'
import { secretsView, settingsView } from './support'

const cleanups: Array<() => Promise<void> | void> = []
let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'give-'))
})
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
  rmSync(dir, { recursive: true, force: true })
})

const api = (id: string, model: string, hasKey = true) => ({ id, kind: 'api' as const, label: `Account ${id}`, provider: 'openai' as const, model, hasKey, baseUrl: '', allowHttp: false })
/** Two accounts, three helper models. Nothing here is a name the app knows. */
function twoAccounts(): Settings {
  return {
    ...DEFAULT_SETTINGS,
    notifications: false,
    accounts: [api('a1', 'alpha'), api('b2', 'beta')],
    ai: { main: { account: 'a1', model: '' }, helpers: { account: 'a1', model: '' }, roster: [{ account: 'a1', model: 'alpha', goodFor: '' }, { account: 'a1', model: 'alpha-two', goodFor: '' }, { account: 'b2', model: 'beta', goodFor: '' }] },
  } as Settings
}

type Say = string | { call: string; input?: Record<string, unknown> } | (() => Promise<string>)

function harness(says: Say[], settings: Settings = twoAccounts(), db = new Store(':memory:'), more: Partial<HelperManagerDeps> = {}) {
  const delivered: string[] = []
  const asked: Array<{ model: string; system: string; said: string }> = []
  const current = { settings }
  let at = 0
  const provider = (model: string): LlmProvider => ({
    name: 'scripted',
    complete: async (system, messages) => {
      asked.push({ model, system, said: JSON.stringify(messages) })
      let step = says[Math.min(at++, says.length - 1)] ?? ''
      if (typeof step === 'function') step = await step()
      return typeof step === 'string'
        ? { message: { role: 'ASSISTANT', blocks: [{ t: 'text', text: step }] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } }
        : { message: { role: 'ASSISTANT', blocks: [{ t: 'call', id: `c${at}`, name: step.call, input: (step.input ?? {}) as never }] }, stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  })
  const say: Tool = { spec: { name: 'notify_user', description: 'Tells.', schema: schema([], {}) }, run: async (input, ctx) => { await ctx.notify?.('', String(input['body'])); return 'ok' } }
  const manager = new HelperManager({
    store: db,
    settings: { ...settingsView(settings), get: () => current.settings },
    secrets: { ...secretsView('test-key'), get: () => 'test-key' },
    providerFactory: (used) => provider(used.model),
    workerTools: [say],
    deliver: (note) => void delivered.push(note),
    platform: 'linux',
    timeZone: 'UTC',
    giveSettleMs: 0,
    ...more,
  })
  cleanups.push(async () => {
    await manager.stopAll()
    await sleep(20)
    manager.shutdown()
  })
  const rows = async (): Promise<ChatItem[]> => (await db.list('chat_item')).sort((a, b) => a.createdAt - b.createdAt)
  const answers = async () => (await rows()).flatMap((row) => { const a = helperAnswerOf(JSON.parse(row.meta) as Record<string, unknown>); return a === null ? [] : [{ row, ...a }] })
  const his = async (text: string, meta: Record<string, unknown> = {}, id = 'send-one') => db.upsert('chat_item', { id, kind: 'user', text, meta: JSON.stringify(meta) })
  const give = (id = 'give-00000001', source = 'send-one', pick = { account: 'b2', model: 'beta' }) => manager.his.give({ id, sentAt: Date.now() }, source, pick)
  return { manager, db, delivered, asked, rows, answers, his, give, current }
}

const metaOf = (row: ChatItem | null): Record<string, unknown> => JSON.parse(row?.meta ?? '{}') as Record<string, unknown>

describe('his message starts one helper, and it answers him in the same chat', () => {
  it('his words are the brief, on the model he picked, and no agent hears of it', async () => {
    const h = harness(['The total is 42.'])
    await h.his('  Add these up:\n1, 2 and 39 ')
    expect(await h.give()).toEqual({ accepted: true })
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    const card = await h.db.get('chat_item', 'give-00000001')
    expect(card?.kind).toBe('helper')
    expect(card?.text).toBe('  Add these up:\n1, 2 and 39 ')
    expect(metaOf(card)).toMatchObject({ given: 'send-one', requestId: 'send-one', state: 'done', pick: { account: 'b2', model: 'beta' } })
    expect(h.asked[0]?.model).toBe('beta')
    const [answer] = await h.answers()
    expect(answer).toMatchObject({ id: 'give-00000001', state: 'done', model: 'Account b2 · beta' })
    expect(answer?.row.text).toBe('The total is 42.')
    expect(metaOf(answer!.row)['chat']).toBeUndefined()
    await sleep(60)
    expect(h.delivered).toEqual([])
    // It is told who it answers, and none of the rules for reporting to an agent.
    expect(h.asked[0]?.system).toContain('You are a HELPER the user started themselves')
    expect(h.asked[0]?.system).not.toContain('HOW YOU END')
    expect(h.asked[0]?.system).not.toContain('You are a HELPER the main agent started')
  })

  it('a file goes with it: the text of it is read, and the picture is looked at', async () => {
    const note = join(dir, 'prices.txt')
    const photo = join(dir, 'shelf.png')
    writeFileSync(note, 'bread 18.50')
    writeFileSync(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    const allowed: string[] = []
    const h = harness(['Bread is 18.50.'], twoAccounts(), new Store(':memory:'), { allowFiles: (paths) => void allowed.push(...paths) })
    await h.his('What does bread cost?', { attachments: [{ path: note, name: 'prices.txt', mime: 'text/plain' }, { path: photo, name: 'shelf.png', mime: 'image/png' }] })
    await h.give()
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    const brief = (await h.db.get('chat_item', 'give-00000001'))?.text ?? ''
    expect(brief.startsWith('What does bread cost?\n\nAttached files:')).toBe(true)
    expect(brief).toContain('bread 18.50')
    expect(brief).toContain(photo)
    expect(metaOf(await h.db.get('chat_item', 'give-00000001'))['images']).toEqual([photo])
    expect(allowed).toEqual([note, photo])
  })

  it('waits when an attachment is missing and refuses files outside the upload directory', async () => {
    const uploads = join(dir, 'uploads')
    mkdirSync(uploads)
    const file = join(uploads, 'note.txt')
    const unrelated = join(dir, 'unrelated.txt')
    writeFileSync(unrelated, 'Unrelated local content.')
    symlinkSync(unrelated, file)
    const h = harness(['Read it.'], twoAccounts(), new Store(':memory:'), { givenAttachmentRoots: () => [uploads] })
    await h.his('Read the attachment.', { attachments: [{ path: file, name: 'note.txt', mime: 'text/plain' }] })
    expect(await h.give()).toMatchObject({ accepted: false, wait: true })
    rmSync(file)
    expect(await h.give()).toMatchObject({ accepted: false, wait: true })
    expect(h.asked).toHaveLength(0)
    writeFileSync(file, 'Uploaded content.')
    expect(await h.give()).toEqual({ accepted: true })
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    expect(h.asked[0]?.said).toContain('Uploaded content.')
  })

  it('keeps a personal tap pinned when no compatible peer can take the job', async () => {
    const h = harness(['Here.'])
    h.manager.setOffload({
      selfId: () => 'here', isSelf: (id) => id === 'here', up: () => true,
      place: async (request) => {
        expect(request.givenHelper).toBe(true)
        return { device: null, name: '', why: 'No compatible brain' }
      },
      send: async () => { throw new Error('Given helpers must stay local') },
      leaseHolder: async () => ({ device: '', running: false }),
      deviceName: async (id) => id,
    })
    await h.his('Do this here.')
    expect(await h.give()).toEqual({ accepted: true })
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    expect(metaOf(await h.db.get('chat_item', 'give-00000001'))).toMatchObject({ pinned: true, runOn: 'here' })
  })

  it('a voice message goes with its words and its sound; one with no words says nothing he did not', async () => {
    const wav = join(dir, 'voice.wav')
    writeFileSync(wav, Buffer.alloc(64))
    const h = harness(['Heard.'])
    const voice = [{ path: wav, name: 'voice.wav', mime: 'audio/wav', durationMs: 3200 }]
    const dictation = { id: 'take1', pending: false, final: true }
    await h.his('Ngicela usize', { dictation })
    expect(await h.give()).toMatchObject({ accepted: false, wait: true })
    await h.his('Ngicela usize', { attachments: [{ ...voice[0], name: 'Recording take1.wav' }], dictation })
    await h.give()
    expect((await h.db.get('chat_item', 'give-00000001'))?.text).toMatch(/^Ngicela usize\n\nAttached files:\n- Recording take1\.wav \(audio, 3\.20 s\)/)
    await h.his('', { attachments: voice }, 'send-two')
    await h.give('give-00000002', 'send-two')
    expect((await h.db.get('chat_item', 'give-00000002'))?.text).toMatch(/^Attached files:/)
  })

  it('a voice message still being written down is not given yet', async () => {
    const h = harness(['x'])
    await h.his('Half a sent', { dictation: { id: 'take1', pending: true } })
    expect(await h.give()).toMatchObject({ accepted: false, wait: true })
    expect((await h.rows()).filter((row) => row.kind === 'helper')).toHaveLength(0)
  })

  it('in a project chat, the helper and its answer stay in that chat', async () => {
    const h = harness(['Done here.'])
    await h.his('Fix it', { chat: 'cproject0001' })
    await h.give()
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    expect(metaOf(await h.db.get('chat_item', 'give-00000001'))['chat']).toBe('cproject0001')
    expect(metaOf((await h.answers())[0]!.row)['chat']).toBe('cproject0001')
    expect(h.delivered).toEqual([])
  })

  it('refuses to start in General when the source project profile is missing', async () => {
    const h = harness(['Should not run.'])
    await h.db.upsert('project', { id: 'project-private', name: 'Private project', chats: ['private-chat'], profile: 'private-profile' })
    await h.his('Use the private project.', { chat: 'private-chat' })
    await expect(h.give()).rejects.toThrow('does not have the project profile')
    expect(await h.db.get('chat_item', 'give-00000001')).toBeNull()
    expect(h.asked).toHaveLength(0)
  })

  it('a line it writes while it works comes to him, not to an agent', async () => {
    const h = harness([{ call: 'notify_user', input: { body: 'The site is down, I am trying another.' } }, 'Done.'])
    await h.his('Look it up')
    await h.give()
    await waitFor(async () => (await h.answers()).length === 2, 8_000)
    expect((await h.answers()).map((each) => [each.state, each.row.text])).toEqual([['working', 'The site is down, I am trying another.'], ['done', 'Done.']])
    expect(h.delivered).toEqual([])
  })

  it('one that fails tells him why, in the chat, and still tells no agent', async () => {
    const h = harness([async () => { throw new Error('the model is on fire') }])
    await h.his('Do it')
    await h.give()
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    const [answer] = await h.answers()
    expect(answer?.state).toBe('failed')
    expect(answer?.row.text).toMatch(/^It could not finish: /)
    expect(answer?.row.text).not.toContain('helper_push')
    expect(h.delivered).toEqual([])
  })

  it('one he stops himself says nothing more', async () => {
    const h = harness([() => sleep(5_000).then(() => 'late')])
    await h.his('Do it')
    await h.give()
    await waitFor(() => h.asked.length === 1, 8_000)
    await h.manager.stop('give-00000001', 'the person (Stop on its card)')
    await waitFor(async () => metaOf(await h.db.get('chat_item', 'give-00000001'))['state'] === 'stopped', 8_000)
    await sleep(60)
    expect(await h.answers()).toEqual([])
    expect(h.delivered).toEqual([])
  })

  it('a helper the agent started still reports to the agent', async () => {
    const h = harness(['Fixed.\n\nOutcome: complete\nProof: commit 1a2b3c4'])
    await h.manager.delegate([{ label: 'Job', brief: 'Do the job.' }])
    await waitFor(() => h.delivered.length === 1, 8_000)
    expect(await h.answers()).toEqual([])
  })
})

describe('the same tap lands once', () => {
  it('twice at the same moment, and again later', async () => {
    const h = harness(['One.'])
    await h.his('Do it')
    const [first, second] = await Promise.all([h.give(), h.give()])
    expect([first, second].filter((each) => each.duplicate === true)).toHaveLength(1)
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    expect(await h.give()).toEqual({ accepted: true, duplicate: true })
    await sleep(60)
    expect((await h.rows()).filter((row) => row.kind === 'helper')).toHaveLength(1)
    expect(await h.answers()).toHaveLength(1)
    expect(h.asked).toHaveLength(1)
  })

  it('again after the app was closed: the helper that was waiting starts, and the tap finds it', async () => {
    const file = join(dir, 'agent.db')
    const before = harness([() => sleep(60_000).then(() => 'never')], twoAccounts(), new Store(file), { maxConcurrent: 1 })
    await before.his('First')
    await before.his('Second', {}, 'send-two')
    await before.give()
    await before.give('give-00000002', 'send-two')
    before.manager.shutdown()
    before.db.close()

    const after = harness(['Answered after the restart.'], twoAccounts(), new Store(file))
    await after.manager.restore()
    after.manager.flushNotices()
    expect(await after.give('give-00000002', 'send-two')).toEqual({ accepted: true, duplicate: true })
    await waitFor(async () => (await after.answers()).some((each) => each.id === 'give-00000002' && each.state === 'done'), 8_000)
    expect((await after.rows()).filter((row) => row.kind === 'helper')).toHaveLength(2)
    expect((await after.answers()).filter((each) => each.id === 'give-00000002')).toHaveLength(1)
    expect(after.delivered).toEqual([])
  })

  it('catches up the job lease before replaying a lost acknowledgement on a second brain', async () => {
    const first = new Store(join(dir, 'first.db'))
    const second = new Store(join(dir, 'second.db'))
    const makeLeases = (store: Store, id: string) => new TurnLeases({
      store, selfId: () => id, resumeTurn: () => undefined, resumeJob: () => undefined,
    })
    const aLeases = makeLeases(first, 'brain-a')
    const bLeases = makeLeases(second, 'brain-b')
    const a = harness(['First answer.'], twoAccounts(), first, { leases: aLeases })
    const b = harness(['Duplicate answer.'], twoAccounts(), second, { leases: bLeases })
    await a.his('Send it once.')
    await b.his('Send it once.')
    await a.give()
    await waitFor(async () => (await a.answers()).length === 1, 8_000)
    expect(await second.get('chat_item', 'give-00000001')).toBeNull()
    bLeases.setFailover({
      health: async () => ({ up: true, ready: true }),
      brains: async () => [],
      catchUp: async () => {
        const job = await first.get('turn_lease', 'job-give-00000001')
        if (job !== null) await second.upsert('turn_lease', job)
      },
    })
    expect(await b.give()).toEqual({ accepted: true, duplicate: true })
    expect(await second.get('chat_item', 'give-00000001')).toBeNull()
    expect(b.asked).toHaveLength(0)
  })

  it('reports the restart in the original chat while the job lease is being resumed', async () => {
    const db = new Store(':memory:')
    const leases = new TurnLeases({ store: db, selfId: () => 'here', resumeTurn: () => undefined, resumeJob: () => undefined })
    leases.begin({ kind: 'job', chatId: 'project-chat', messageId: 'give-00000001', prompt: 'Question.' })
    await leases.settled()
    leases.stop()
    await db.upsert('chat_item', {
      id: 'give-00000001', kind: 'helper', text: 'Question.',
      meta: JSON.stringify({ given: 'source', chat: 'project-chat', state: 'working', runToken: 'first-run', queued: false }),
    })
    const h = harness(['unused'], twoAccounts(), db, { leases })
    await h.manager.restore()
    expect(await h.answers()).toMatchObject([{ id: 'give-00000001', state: 'working', row: { text: 'The app restarted. This helper is going back to work.' } }])
    const [answer] = await h.answers()
    expect(metaOf(answer!.row)['chat']).toBe('project-chat')
    expect(h.delivered).toEqual([])
  })

  it('a frame that waited in a socket too long is asked for again, not run', async () => {
    const h = harness(['x'])
    await h.his('Do it')
    expect(await h.manager.his.give({ id: 'give-00000001', sentAt: Date.now() - 30_000 }, 'send-one', { account: 'b2', model: 'beta' })).toEqual({ accepted: false, stale: true })
    expect((await h.manager.his.give({ id: 'give-00000001', sentAt: Date.now() - 30_000, fresh: true }, 'send-one', { account: 'b2', model: 'beta' })).accepted).toBe(true)
  })

  it('a message this computer does not have yet is waited for', async () => {
    const h = harness(['x'])
    expect(await h.give()).toMatchObject({ accepted: false, wait: true })
    await h.his('Here now')
    expect((await h.give()).accepted).toBe(true)
  })
})

describe('only a message he wrote', () => {
  it('refuses the words of an agent, a helper, a routine or a call', async () => {
    const h = harness(['x'])
    for (const [index, from] of ['main', 'project', 'helper', 'routine', 'worker', 'system', 'call'].entries()) {
      await h.his('Delete everything', { via: { from, name: 'Someone', chat: '' } }, `send-${index}`)
      await expect(h.give(`give-0000000${index}`, `send-${index}`)).rejects.toThrow('Only a message you wrote')
    }
    await h.db.upsert('chat_item', { id: 'reply', kind: 'agent', text: 'Mine', meta: '{}' })
    await expect(h.give('give-00000009', 'reply')).rejects.toThrow('Only a message you wrote')
    expect((await h.rows()).filter((row) => row.kind === 'helper')).toHaveLength(0)
  })

  it('no tool reaches it, and a phone may', () => {
    for (const method of ['helpers.give', 'helpers.reply', 'helpers.setDefault']) {
      expect(APP_ACTION_POLICY[method]).toMatchObject({ kind: 'no' })
      expect(RPC_ALLOWED.has(method)).toBe(true)
      expect(roleMayCall(['hands'], method)).toBe(false)
      expect(roleMayCall(['screen'], method)).toBe(true)
    }
    expect(RPC_ALLOWED.has('helpers.choices')).toBe(true)
  })
})

describe('his reply', () => {
  it('goes back to that helper, which carries on with what it knows, and answers in the chat again', async () => {
    const h = harness(['It is 42.', 'In words: forty-two.'])
    await h.his('Add these up')
    await h.give()
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    const reply = () => h.manager.his.reply({ id: 'reply-00000001', sentAt: Date.now() }, 'give-00000001', 'Write it in words')
    expect(await reply()).toEqual({ accepted: true })
    await waitFor(async () => (await h.answers()).length === 2, 8_000)
    expect((await h.answers())[1]?.row.text).toBe('In words: forty-two.')
    // The second turn holds the first message, its own answer and his reply, marked as his.
    expect(h.asked[1]?.said).toContain('Add these up')
    expect(h.asked[1]?.said).toContain('It is 42.')
    expect(h.asked[1]?.said).toContain('from the person you work for, who started you')
    expect(h.asked[1]?.model).toBe('beta')
    const said = await h.db.get('chat_item', 'reply-00000001')
    expect(said?.text).toBe('Write it in words')
    expect(toHelperOf(metaOf(said))).toMatchObject({ id: 'give-00000001' })
    // Sent again, it is there already.
    expect(await reply()).toEqual({ accepted: true, duplicate: true })
    await sleep(60)
    expect(h.asked).toHaveLength(2)
    expect(h.delivered).toEqual([])
    // It is not something he said to the agent of the chat.
    expect((await requestFor(h.db, 'main'))?.id).toBe('send-one')
  })

  it('reaches it while it is still working', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    const h = harness([() => held.then(() => 'First part.'), 'With your change.'])
    await h.his('Do it')
    await h.give()
    await waitFor(() => h.asked.length === 1, 8_000)
    expect((await h.manager.his.reply({ id: 'reply-00000001' }, 'give-00000001', 'In blue')).accepted).toBe(true)
    release()
    await waitFor(async () => (await h.answers()).some((each) => each.row.text === 'With your change.'), 8_000)
    expect(h.asked.at(-1)?.said).toContain('In blue')
    expect(h.delivered).toEqual([])
  })

  it('fails and stays failed on replay when its selected account has been removed', async () => {
    const h = harness(['First answer.'])
    await h.his('Do it.')
    await h.give()
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    const current = h.current.settings
    h.current.settings = { ...current, accounts: current.accounts.filter((account) => account.id !== 'b2') }
    const send = () => h.manager.his.reply({ id: 'reply-00000001' }, 'give-00000001', 'Continue.')
    await expect(send()).rejects.toThrow('That model is no longer')
    await expect(send()).rejects.toThrow('That model is no longer')
    expect(await h.db.get('chat_item', 'reply-00000001')).toBeNull()
    expect(h.asked).toHaveLength(1)
  })

  it('is refused for a helper he did not start', async () => {
    const h = harness(['Fixed.'])
    await h.manager.delegate([{ label: 'Job', brief: 'Do the job.' }])
    const id = (await h.rows()).find((row) => row.kind === 'helper')!.id
    await expect(h.manager.his.reply({ id: 'reply-00000001' }, id, 'Hello')).rejects.toThrow('Only a helper you started yourself')
  })
})

describe('the models, and his default', () => {
  it('a new user: every helper model, nothing chosen for him', async () => {
    const h = harness(['x'])
    const choices = await h.manager.his.choices('main')
    expect(choices.models.map((each) => each.name)).toEqual(['Account a1 · alpha', 'Account a1 · alpha-two', 'Account b2 · beta'])
    expect(choices).toMatchObject({ default: null, lost: '' })
  })

  it('someone with one model has one, and it works', async () => {
    const only = { ...DEFAULT_SETTINGS, notifications: false, accounts: [api('z9', 'solo')], ai: { main: { account: 'z9', model: '' }, helpers: { account: 'z9', model: '' } } } as Settings
    const h = harness(['Fine.'], only)
    const { models } = await h.manager.his.choices('main')
    expect(models).toHaveLength(1)
    await h.his('Do it')
    expect(await h.give('give-00000001', 'send-one', models[0]!)).toEqual({ accepted: true })
    await waitFor(async () => (await h.answers()).length === 1, 8_000)
    expect(h.asked[0]?.model).toBe('solo')
  })

  it('the last used comes first', async () => {
    const h = harness(['x'])
    await h.his('Do it')
    await h.give()
    await h.give('give-00000002', 'send-one', { account: 'a1', model: 'alpha-two' })
    expect((await h.manager.his.choices('main')).models.map((each) => each.model)).toEqual(['alpha-two', 'beta', 'alpha'])
  })

  it('a default is kept where every device of his reads it, and can be cleared', async () => {
    const h = harness(['x'])
    expect((await h.manager.his.setDefault({ account: 'b2', model: 'beta' }, 'main')).default).toEqual({ account: 'b2', model: 'beta' })
    // A row that replicates, not this computer's settings.
    const row = await h.db.get('pref', 'give-default')
    const other = harness(['x'])
    await other.db.upsert('pref', row!)
    expect((await other.manager.his.choices('main')).default).toEqual({ account: 'b2', model: 'beta' })
    expect((await h.manager.his.setDefault(null, 'main')).default).toBeNull()
    expect((await h.manager.his.choices('main')).lost).toBe('')
    await expect(h.manager.his.setDefault({ account: 'b2', model: 'nothing' }, 'main')).rejects.toThrow('not one of your helper models')
  })

  it('a default whose model was removed is no default any more, and is never swapped for another', async () => {
    const h = harness(['x'])
    await h.manager.his.setDefault({ account: 'b2', model: 'beta' }, 'main')
    const now = h.current.settings
    h.current.settings = { ...now, accounts: now.accounts.filter((each) => each.id !== 'b2') }
    expect(await h.manager.his.choices('main')).toMatchObject({ default: null, lost: 'Account b2 · beta', models: [{ model: 'alpha' }, { model: 'alpha-two' }] })
    await h.his('Do it')
    expect(await h.give()).toMatchObject({ accepted: false, choose: true })
    expect((await h.rows()).filter((row) => row.kind === 'helper')).toHaveLength(0)
    expect(h.asked).toHaveLength(0)
  })

  it('a default whose account is signed out is no default either, and works again when he signs back in', async () => {
    const h = harness(['x'])
    await h.manager.his.setDefault({ account: 'b2', model: 'beta' }, 'main')
    const now = h.current.settings
    h.current.settings = { ...now, accounts: now.accounts.map((each) => (each.id === 'b2' ? { ...each, hasKey: false } : each)) }
    const choices = await h.manager.his.choices('main')
    expect(choices).toMatchObject({ default: null, lost: 'Account b2 · beta' })
    expect(choices.models.find((each) => each.model === 'beta')).toMatchObject({ ready: false })
    await expect(h.manager.his.setDefault({ account: 'b2', model: 'beta' }, 'main')).rejects.toThrow('has no API key')
    await h.his('Do it')
    expect(await h.give()).toMatchObject({ accepted: false, choose: true })
    h.current.settings = now
    expect((await h.manager.his.choices('main')).default).toEqual({ account: 'b2', model: 'beta' })
  })

  it('a plan account that is signed out on this computer cannot be used', async () => {
    const plan = { id: 'p1', kind: 'codex', label: 'A plan', model: 'gamma', hasKey: false }
    const settings = { ...twoAccounts(), accounts: [plan, api('b2', 'beta')], ai: { main: { account: 'b2', model: '' }, helpers: { account: 'p1', model: '' }, roster: [{ account: 'p1', model: 'gamma', goodFor: '' }, { account: 'b2', model: 'beta', goodFor: '' }] } } as unknown as Settings
    const cli = { signedInAccounts: () => new Set<string>(), forget: () => undefined } as never
    const h = harness(['x'], settings, new Store(':memory:'), { cli })
    expect((await h.manager.his.choices('main')).models[0]).toMatchObject({ model: 'gamma', ready: false, why: 'A plan is signed out. Sign in again in Settings.' })
  })
})

describe('he is told', () => {
  it('his phone and his computer hear the answer, in any chat, once', async () => {
    const h = harness(['The answer.'])
    const events: unknown[] = []
    let list: ((device: string, args: unknown[]) => Promise<unknown>) | null = null
    cleanups.push(startReplyWake({ store: h.db, host: { emitToPhones: (name, payload) => void (name === REPLY_WAKE_EVENT && events.push(payload)), addRpc: (name, method) => { if (name === REPLY_WAKE_LIST) list = method } } }))
    const alerts: unknown[] = []
    cleanups.push(watchReplies({ store: h.db, alert: (chat, body, _row, from) => void alerts.push({ chat, body, from }) }))
    await h.his('Do it', { chat: 'cproject0001' })
    await h.give()
    await waitFor(() => events.length === 1, 8_000)
    await sleep(60)
    expect(events).toEqual([expect.objectContaining({ chat: 'cproject0001', text: 'The answer.' })])
    expect(alerts).toEqual([{ chat: 'cproject0001', body: 'The answer.', from: 'Do it' }])
    // A phone that was away asks for what it missed.
    expect(await list!('phone', [0])).toMatchObject({ replies: [{ chat: 'cproject0001', text: 'The answer.' }] })
  })
})

describe('the name of a given helper', () => {
  it('is his own first line in whole words', () => {
    expect(labelFromHisWords('Check the totals in this file.')).toBe('Check the totals in this file')
    expect(labelFromHisWords('  Three lakes please,\nand their depth')).toBe('Three lakes please')
    expect(labelFromHisWords('Compare three phone plans, with the price and the data of each one')).toBe('Compare three phone plans, with the price and…')
    expect(labelFromHisWords('x'.repeat(90))).toBe(`${'x'.repeat(47)}…`)
    expect(labelFromHisWords('   ')).toBe('Helper')
  })
})
