import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { WHATSAPP_WORKER, whatsappWorkerInput } from '../src/headless/whatsapp'
import { Store } from '../src/main/db'
import { EventRouter } from '../src/main/workers/router'
import { WorkerStore } from '../src/main/workers/store'

const preview = {
  id: '00000000-1111-2222-3333-444444444444',
  sender: 'Sam',
  chat: 'Family',
  text: '[voice note]',
  time: Date.UTC(2026, 11, 18, 18),
  group: true,
}

afterEach(() => vi.useRealTimers())

it('routes paired-phone previews through the WhatsApp desk filter and deduplicates replayed receipts', async () => {
  vi.useFakeTimers()
  const dir = mkdtempSync(join(tmpdir(), 'phone-whatsapp-'))
  const workers = new WorkerStore(dir)
  const store = new Store(':memory:')
  const runDesk = vi.fn(async () => ({ deskId: 'desk', state: 'done' as const, result: '' }))
  const router = new EventRouter({ store, workers, desk: { runDesk } })
  try {
    await store.upsert('trigger', {
      name: 'WhatsApp desk',
      kind: 'event',
      spec: JSON.stringify({ worker: WHATSAPP_WORKER, event: 'whatsapp.*' }),
      prompt: 'Triage WhatsApp messages.',
      enabled: true,
      gatherSeconds: 60,
      profile: 'Personal-',
    })
    await router.start()
    const input = whatsappWorkerInput('phone-id', preview)
    expect(input).toMatchObject({
      source: 'whatsapp',
      event: 'whatsapp.message',
      payload: { sender: 'Sam', title: 'Family', text: '[voice note]', time: '2026-12-18T18:00:00.000Z', is_group: true },
    })
    const event = workers.addEvent(WHATSAPP_WORKER, input)
    expect(event).not.toBeNull()
    await router.offer(event!)
    expect(workers.addEvent(WHATSAPP_WORKER, input)).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runDesk).toHaveBeenCalledTimes(1)
    expect(workers.events({ status: 'routed' })).toHaveLength(1)
  } finally {
    router.stop()
    workers.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('rejects invalid previews before they reach the worker', () => {
  for (const patch of [{ id: 'wrong' }, { sender: ' ' }, { time: NaN }, { time: 1e17 }, { group: 'yes' }, { text: '' }]) {
    expect(() => whatsappWorkerInput('phone-id', { ...preview, ...patch })).toThrow('Invalid WhatsApp event.')
  }
  expect(whatsappWorkerInput('phone-id', { ...preview, group: false, text: '[photo]' }).payload)
    .toMatchObject({ is_group: false, text: '[photo]' })
})
