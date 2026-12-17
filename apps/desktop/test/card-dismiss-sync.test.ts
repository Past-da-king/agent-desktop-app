import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type ChatEvent } from '@agent/core'
import { isDismissedCard, isLiveCard, needsHim } from '../src/shared/card-state'
import { CHANNELS } from '../src/shared/channels'
import { RPC_ALLOWED, RPC_CHANNELS } from '../src/shared/rpc-methods'
import { isOpenCard } from '../src/shared/device-list'
import { Store } from '../src/main/db'
import { guardRemoteCall } from '../src/main/devices/rpc-policy'
import { Runner } from '../src/main/runtime/runner'
import { secretsView, settingsView } from './support'

let store: Store | null = null
const runners: Runner[] = []

afterEach(() => {
  for (const r of runners.splice(0)) r.dispose()
  store?.close()
  store = null
})

describe('approval dismissal sync state', () => {
  it('treats dismissed cards as neither live nor open on any device', () => {
    const pending = { kind: 'approval', meta: JSON.stringify({ summary: 'Send email', decision: '' }) }
    expect(isLiveCard(pending)).toBe(true)
    expect(needsHim(pending)).toBe(true)
    expect(isOpenCard(pending)).toBe(true)

    const dismissed = {
      kind: 'approval',
      meta: JSON.stringify({
        summary: 'Send email',
        decision: '',
        dismissedAt: 1797465000000,
        closedAt: 1797465000000,
        closedReason: 'dismissed',
        closedWhy: 'Dismissed by Ayanda A35',
      }),
    }
    expect(isDismissedCard(dismissed)).toBe(true)
    expect(isLiveCard(dismissed)).toBe(false)
    expect(needsHim(dismissed)).toBe(false)
    expect(isOpenCard(dismissed)).toBe(false)
  })

  it('exposes chat.dismiss on channels, RPC allowlist, and screen/brain role guard only', () => {
    expect(CHANNELS.chat.dismiss).toBe('agent:chat.dismiss')
    expect(RPC_CHANNELS['chat.dismiss']).toBe('agent:chat.dismiss')
    expect(RPC_ALLOWED.has('chat.dismiss')).toBe(true)
    expect(guardRemoteCall('chat.dismiss', [['c1', 'c2']], ['screen'])).toEqual([['c1', 'c2']])
    expect(guardRemoteCall('chat.dismiss', [['c1']], ['brain'])).toEqual([['c1']])
    expect(() => guardRemoteCall('chat.dismiss', [['c1']], ['hands'])).toThrow(/not available/)
  })

  it('Runner.dismiss closes undecided cards as dismissed without ever approving and keeps decided decisions intact', async () => {
    store = new Store(':memory:')
    const now = 1_797_465_200_000
    await store.upsert('chat_item', {
      id: 'app-pending',
      kind: 'approval',
      text: 'Send invoice',
      meta: JSON.stringify({ summary: 'Send invoice', decision: '', chat: 'main' }),
    })
    await store.upsert('chat_item', {
      id: 'app-done',
      kind: 'approval',
      text: 'Old approved',
      meta: JSON.stringify({ summary: 'Old approved', decision: 'approve', decisionAt: now - 1000, chat: 'main' }),
    })
    const events: ChatEvent[] = []
    const runner = new Runner({
      store,
      now: () => now,
      emit: (e) => events.push(e),
      notify: () => undefined,
      isFocused: () => false,
      timeZone: 'UTC',
      settings: settingsView({ ...DEFAULT_SETTINGS }),
      secrets: secretsView('test-key'),
      tools: [],
      providerFactory: () => null,
    })
    runners.push(runner)

    const count = await runner.dismiss(['app-pending', 'app-done', 'missing-id'], "Ayanda's A35")
    expect(count).toBe(2)

    const pRow = await store.get('chat_item', 'app-pending')
    const pMeta = JSON.parse(pRow!.meta) as Record<string, unknown>
    expect(pMeta['decision']).toBe('')
    expect(pMeta['closedReason']).toBe('dismissed')
    expect(pMeta['closedAt']).toBe(now)
    expect(pMeta['dismissedAt']).toBe(now)
    expect(isLiveCard(pRow!)).toBe(false)

    const dRow = await store.get('chat_item', 'app-done')
    const dMeta = JSON.parse(dRow!.meta) as Record<string, unknown>
    expect(dMeta['decision']).toBe('approve')
    expect(dMeta['dismissedAt']).toBe(now)
    expect(dMeta['closedReason']).toBeUndefined()
    expect(events.some((e) => e.type === 'chat_changed')).toBe(true)
  })
})
