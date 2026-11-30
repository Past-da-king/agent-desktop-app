import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { forwardProjectTurnEnd, projectEndState } from '../src/main/runtime/project-turn-forward'
let store: Store
const sent: string[] = []
const setup = async () => {
 store = new Store(':memory:'); sent.length = 0
 await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
 await store.upsert('chat_item', { kind: 'user', text: 'Build it', meta: JSON.stringify({ chat: 'pc123456' }) })
}
const forward = (turn: string, text: string, state: 'finished' | 'stopped' | 'blocked' | 'waiting' | 'failed' = 'finished', alreadySent: string[] = []) =>
 forwardProjectTurnEnd({ store, chat: 'pc123456', turn, state, text, alreadySent, deliver: async (message: string) => { sent.push(message) } })
afterEach(() => store?.close())
describe('project turn end delivery', () => {
 it('forwards once', async () => { await setup(); await forward('t1', 'Done.'); await forward('t1', 'Done.'); expect(sent).toHaveLength(1); expect(sent[0]).toContain('[From project Example, chat Build it (pc123456), finished] Done.') })
 it('retries after delivery fails before the message is stored', async () => {
   await setup()
   await expect(forwardProjectTurnEnd({ store, chat: 'pc123456', turn: 't1', state: 'finished', text: 'Done.', alreadySent: [], deliver: async () => { throw new Error('failed before store') } })).rejects.toThrow()
   await forward('t1', 'Done.')
   expect(sent).toHaveLength(1)
 })
 it('does not resend a matching message_main', async () => { await setup(); await forward('t1', 'Done.', 'finished', ['Done.']); expect(sent).toHaveLength(0) })
 it('does not forward a replay', async () => { await setup(); await forward('t1', 'Done.'); await forward('t1', 'Done.'); expect(sent).toHaveLength(1) })
 it('does not repeat a message replicated from another node', async () => {
   await setup()
   const id = 'project-end-' + createHash('sha256').update('pc123456:t1').digest('hex')
   await store.upsert('chat_item', { id, kind: 'user', text: 'From project', meta: '{}' })
   await forward('t1', 'Done.')
   expect(sent).toHaveLength(0)
 })
 it('recovers a claim after a crash before the main message was stored', async () => {
   const path = join(mkdtempSync(join(tmpdir(), 'project-forward-')), 'agent.db')
   store = new Store(path)
   await store.upsert('project', { id: 'p1', name: 'Example', chats: ['pc123456'] })
   await store.claimProjectTurnForward('pc123456', 't1', 'not-yet-stored')
   store.close()
   store = new Store(path)
   sent.length = 0
   await forward('t1', 'Done.')
   expect(sent).toHaveLength(1)
 })
 it('does not echo an incoming message when no assistant replied', async () => { await setup(); await forward('t1', ''); expect(sent).toHaveLength(0) })
 it.each(['blocked', 'stopped', 'failed', 'waiting'] as const)('includes %s end state', async (state) => { await setup(); await forward('t1', 'Update', state); expect(sent[0]).toContain(', ' + state + '] Update') })
})

describe('turn end state signals', () => {
 it('uses run, pending card and task status rather than words in the reply', () => {
   expect(projectEndState({ aborted: false, failed: false, waiting: false, blocked: false })).toBe('finished')
   expect(projectEndState({ aborted: true, failed: false, waiting: true, blocked: true })).toBe('stopped')
   expect(projectEndState({ aborted: false, failed: true, waiting: true, blocked: true })).toBe('failed')
   expect(projectEndState({ aborted: false, failed: false, waiting: true, blocked: true })).toBe('waiting')
   expect(projectEndState({ aborted: false, failed: false, waiting: false, blocked: true })).toBe('blocked')
 })
})
