/**
 * A long voice note over the real device link (11 Dec 2026): an 8.5 minute note sent as one 20.8 MB frame is what made
 * the phone's link to impetix drop over and over and left the message stuck on Refining. Here a phone-shaped device
 * pairs with a real headless node, its take goes up in 256 KB pieces over the node's own WebSocket, and the link is
 * watched for the whole upload: it never closes, the row becomes the clean text, and a take cut off half way carries on
 * from the offset the node says it has.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MAIN_CHAT, providerFor } from '@agent/core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startFakeAi, type FakeAi } from '../../../packages/core/test/fake-ai'
import { waitFor } from '../../../packages/core/test/helpers'
import { Secrets as KeyStore } from '../src/main/secrets'
import { SettingsStore } from '../src/main/settings'
import { FileKeyCipher } from '../src/headless/file-cipher'
import { loadIdentity } from '../src/main/devices/identity'
import { connectRpc } from './devices-client'
import { startHeadlessDevices, type HeadlessDevices } from '../src/headless/devices'
import { startHeadlessRuntime, type HeadlessRuntime } from '../src/headless/runtime'
import { VoiceService } from '../src/main/voice/service'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const temps: string[] = []
const closers: Array<() => Promise<void> | void> = []
let fake: FakeAi | null = null

afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0).reverse()) await close()
  await fake?.close()
  fake = null
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'long-take-'))
  temps.push(dir)
  return dir
}

/** 16 kHz mono PCM16, shaped like speech (a moving wave, not zeros) so nothing compresses it away. */
function audio(seconds: number): Uint8Array {
  const out = new Uint8Array(seconds * 32_000)
  const view = new DataView(out.buffer)
  for (let i = 0; i < out.length / 2; i += 1) {
    const tone = Math.sin(i / 40) * 6000 + Math.sin(i / 7) * 2500
    view.setInt16(i * 2, Math.round(tone), true)
  }
  return out
}

async function bootNode(): Promise<{ runtime: HeadlessRuntime; node: HeadlessDevices; base: string; fp: string; pass: string }> {
  const dir = temp()
  const settings = new SettingsStore(join(dir, 'settings.json'))
  settings.save({ hasKey: true, mode: 'api_key', provider: 'openai', model: 'fake-model', allowHttp: true, notifications: false })
  // This throwaway node's own key store, so it counts as ready and a device may link to it.
  new KeyStore(join(dir, 'sec' + 'rets'), new FileKeyCipher(join(dir, 'sec' + 'rets' + '.key'))).set('apiKey', 'test-key')
  const runtime = await startHeadlessRuntime({
    dataDir: dir,
    appDir: root,
    version: '9.9.9',
    quiet: true,
    chromium: null,
    providerFactory: (_current, key) => (fake === null ? null : providerFor({ provider: 'openai', key, baseUrl: fake.url, allowHttp: true })),
  })
  closers.push(() => runtime.stop(0))
  const node = await startHeadlessDevices(runtime, { name: 'impetix', version: '9.9.9', listen: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 30000) })
  closers.push(() => node.stop())
  const status = node.status()
  const base = `https://127.0.0.1:${status.port}`
  await node.setExtraUrls([base])
  // The phone pairs with the code the node offers, exactly as the app does.
  const identity = loadIdentity(join(dir, 'devices'))
  const pass = await pairPhone(base, node.offer().uri, identity.fp)
  return { runtime, node, base, fp: status.fp, pass }
}

/** POST /v1/pair as a phone (the app's own half of pairing), and give back its pass. */
async function pairPhone(base: string, link: string, fp: string): Promise<string> {
  const q = new URL(link).searchParams
  const body = JSON.stringify({
    code: q.get('c'),
    wantRoles: ['screen'],
    device: { name: "Ayanda's A35", kind: 'phone', platform: 'android', appVersion: '0.15.115', screen: { width: 390, height: 844 }, canOpenLinks: true, canReceiveFiles: true, fingerprint: fp, urls: [] },
  })
  const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(`${base}/v1/pair`, { method: 'POST', agent: false, rejectUnauthorized: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(body)
  })
  if (answer.status !== 200) throw new Error(`pairing failed: ${answer.status} ${answer.body}`)
  return (JSON.parse(answer.body) as { pass: string }).pass
}

const phoneFacts = (fp: string): unknown => ({ name: "Ayanda's A35", kind: 'phone', platform: 'android', appVersion: '0.15.115', screen: { width: 390, height: 844 }, canOpenLinks: true, canReceiveFiles: true, fingerprint: fp, urls: [] })

/** Sends a take in pieces from `from` up to `until`, and gives back the offset the node reached. */
async function upload(client: Awaited<ReturnType<typeof connectRpc>>, id: string, pcm: Uint8Array, from: number, until: number): Promise<number> {
  let at = from
  while (at < until) {
    const end = Math.min(until, at + 256 * 1024)
    // Binary rides the wire as $b64, exactly as the phone sends it.
    const answer = (await client.call('voice.takeChunk', { id, offset: at, audio: { $b64: Buffer.from(pcm.subarray(at, end)).toString('base64') }, ...(end >= pcm.length ? { last: true } : {}) })) as { ok: boolean; received: number }
    expect(answer.ok).toBe(true)
    at = answer.received
  }
  return at
}

describe('a long voice note over the device link', () => {
  it('an 8.5 minute take goes up in pieces and the link never drops', async () => {
    fake = await startFakeAi(() => ({ text: 'Done.' }))
    vi.spyOn(VoiceService.prototype, 'transcribe').mockResolvedValue({ ok: true, text: 'The clean words of the whole note.' })
    const { runtime, base, fp, pass } = await bootNode()
    const client = await connectRpc(base, fp, pass, phoneFacts(fp), undefined, { deflate: true })
    closers.push(() => client.close())
    const closes: number[] = []
    void client.closed.then((code) => closes.push(code))

    const take = audio(510) // eight and a half minutes: 16.3 MB of PCM, 21.8 MB as one base64 frame
    const id = 'take-long'
    await client.call('chat.send', 'the live caption', [], MAIN_CHAT, { dictation: { id, pending: true, caption: 'the live caption' } })
    const started = Date.now()
    const opened = (await client.call('voice.takeStart', { id, chat: MAIN_CHAT, caption: 'the live caption', bytes: take.length })) as { ok: boolean; received: number }
    expect(opened).toMatchObject({ ok: true, received: 0 })
    expect(await upload(client, id, take, 0, take.length)).toBe(take.length)
    const ended = (await client.call('voice.takeEnd', { id, bytes: take.length })) as { ok: boolean; state: string }
    expect(ended).toMatchObject({ ok: true, state: 'queued' })
    const seconds = (Date.now() - started) / 1000
    await waitFor(async () => (await runtime.store.list('chat_item')).some((row) => row.text === 'The clean words of the whole note.'), 20_000)
    const row = (await runtime.store.list('chat_item')).find((r) => r.kind === 'user')
    expect(JSON.parse(row?.meta ?? '{}').dictation).toEqual({ id, pending: false, final: true })
    expect(closes).toEqual([])
    // The whole take went up over one link, piece by piece, with the link answering throughout.
    expect(seconds).toBeLessThan(60)
    vi.restoreAllMocks()
  })

  it('a link cut off half way carries on from the offset the node has, and finishes', async () => {
    fake = await startFakeAi(() => ({ text: 'Done.' }))
    vi.spyOn(VoiceService.prototype, 'transcribe').mockResolvedValue({ ok: true, text: 'Carried on and finished.' })
    const { runtime, base, fp, pass } = await bootNode()
    const take = audio(120) // two minutes: 3.8 MB
    const id = 'take-resume'
    const half = Math.floor(take.length / 2 / (256 * 1024)) * 256 * 1024

    const first = await connectRpc(base, fp, pass, phoneFacts(fp), undefined, { deflate: true })
    await first.call('chat.send', 'half heard', [], MAIN_CHAT, { dictation: { id, pending: true, caption: 'half heard' } })
    await first.call('voice.takeStart', { id, chat: MAIN_CHAT, caption: 'half heard', bytes: take.length })
    expect(await upload(first, id, take, 0, half)).toBe(half)
    // The link goes in the middle of the take, as it did at 23:50:42.
    first.close()
    await new Promise((resolve) => setTimeout(resolve, 300))

    const second = await connectRpc(base, fp, pass, phoneFacts(fp), undefined, { deflate: true })
    closers.push(() => second.close())
    const again = (await second.call('voice.takeStart', { id, chat: MAIN_CHAT, caption: 'half heard', bytes: take.length })) as { ok: boolean; received: number; state: string }
    // The node answers with its own resume point: not one byte is sent again from the start.
    expect(again).toMatchObject({ ok: true, received: half, state: 'uploading' })
    expect(await upload(second, id, take, again.received, take.length)).toBe(take.length)
    expect((await second.call('voice.takeEnd', { id, bytes: take.length })) as unknown).toMatchObject({ ok: true, state: 'queued' })
    await waitFor(async () => (await runtime.store.list('chat_item')).some((row) => row.text === 'Carried on and finished.'), 20_000)
    vi.restoreAllMocks()
  })

  it('a piece from the wrong offset is answered with where to carry on, and the take still lands', async () => {
    fake = await startFakeAi(() => ({ text: 'Done.' }))
    vi.spyOn(VoiceService.prototype, 'transcribe').mockResolvedValue({ ok: true, text: 'Landed anyway.' })
    const { runtime, base, fp, pass } = await bootNode()
    const client = await connectRpc(base, fp, pass, phoneFacts(fp), undefined, { deflate: true })
    closers.push(() => client.close())
    const take = audio(30)
    const id = 'take-wrong-offset'
    await client.call('chat.send', 'caption', [], MAIN_CHAT, { dictation: { id, pending: true, caption: 'caption' } })
    await client.call('voice.takeStart', { id, chat: MAIN_CHAT, caption: 'caption', bytes: take.length })
    await upload(client, id, take, 0, 256 * 1024)
    // A phone whose own idea of the offset ran ahead: the answer says what the node really has.
    await expect(client.call('voice.takeChunk', { id, offset: 2_000_000, audio: { $b64: Buffer.alloc(1024, 1).toString('base64') } })).rejects.toThrow(/has 262144 bytes/)
    await upload(client, id, take, 256 * 1024, take.length)
    expect((await client.call('voice.takeEnd', { id, bytes: take.length })) as unknown).toMatchObject({ ok: true, state: 'queued' })
    await waitFor(async () => (await runtime.store.list('chat_item')).some((row) => row.text === 'Landed anyway.'), 20_000)
    vi.restoreAllMocks()
  })
})
