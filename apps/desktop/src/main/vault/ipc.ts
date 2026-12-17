/**
 * The window's view of the Vault: list (no values), add and edit, delete, import a password export, and the person's
 * own show and copy.
 * Show and copy are the person's clicks in this window: paired phones use a separate gate.
 */
import type { VaultItemInput, VaultPrefs } from '@agent/core'

import { AUTHENTICATOR_CHANNELS, LOGIN_CHANNELS, VAULT_CHANNELS } from '../../shared/vault-channels'
import type { IpcMainLike } from '../ipc'
import type { CardEnrolment } from './card-enrol'
import { confirmUnlock, type GatePhone } from './card-gate'
import { importFile, importText } from './import'
import type { VaultStore } from './store'
import { totpHandlers } from './totp-rpc'
import { loginHandlers } from './login-rpc'
import { phoneFieldHandler } from './phone-field'

export interface VaultIpcDeps {
  vault: VaultStore
  approveAuthenticatorEnrollment?: (summary: string, details: string, deviceId: string) => Promise<boolean>
  /** The system clipboard (absent on a headless node). */
  clipboard?: { write(text: string): void; read(): string | Promise<string> }
  /** How long a copied value stays on the clipboard. */
  clearAfterMs?: number
  /** Setting up a phone for card confirmation (absent where there is no window). */
  cardEnrol?: () => CardEnrolment | null
  /** His phone, for the remove-lock fingerprint (absent where there is no window). */
  phone?: () => GatePhone | null
}

export function registerVaultIpc(ipcMain: IpcMainLike, deps: VaultIpcDeps): void {
  const { vault } = deps
  const authenticator = totpHandlers(vault, deps.approveAuthenticatorEnrollment)
  for (const action of Object.keys(AUTHENTICATOR_CHANNELS) as Array<keyof typeof AUTHENTICATOR_CHANNELS>) {
    ipcMain.handle(AUTHENTICATOR_CHANNELS[action], authenticator(action))
  }
  const logins = loginHandlers(vault)
  for (const action of Object.keys(LOGIN_CHANNELS) as Array<keyof typeof LOGIN_CHANNELS>) {
    ipcMain.handle(LOGIN_CHANNELS[action], logins(action))
  }
  ipcMain.handle(VAULT_CHANNELS.phoneField, phoneFieldHandler(vault))
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    [VAULT_CHANNELS.list]: () => vault.list(),
    [VAULT_CHANNELS.save]: (input) => {
      if (typeof input !== 'object' || input === null) throw new Error('That is not a vault item.')
      return vault.save(input as VaultItemInput, 'person')
    },
    [VAULT_CHANNELS.remove]: (id) => {
      vault.remove(idOf(id), 'person')
    },
    [VAULT_CHANNELS.reveal]: (id, field) => {
      const hit = vault.resolve(idOf(id), typeof field === 'string' && field !== '' ? field : undefined, undefined, { person: true })
      if ('error' in hit) throw new Error(hit.error)
      vault.log(hit.item.id, 'reveal', 'person')
      return hit.value
    },
    [VAULT_CHANNELS.copy]: (id, field) => {
      const clipboard = deps.clipboard
      if (clipboard === undefined) throw new Error('There is no clipboard here.')
      const hit = vault.resolve(idOf(id), typeof field === 'string' && field !== '' ? field : undefined, undefined, { person: true })
      if ('error' in hit) throw new Error(hit.error)
      clipboard.write(hit.value)
      vault.log(hit.item.id, 'copy', 'person')
      const value = hit.value
      const timer = setTimeout(() => {
        void Promise.resolve()
          .then(() => clipboard.read())
          .then((now) => {
            if (now === value) clipboard.write('')
          })
          .catch(() => undefined)
      }, deps.clearAfterMs ?? 30_000)
      timer.unref?.()
    },
    [VAULT_CHANNELS.audit]: (limit) => vault.audit(typeof limit === 'number' ? limit : 100),
    [VAULT_CHANNELS.prefs]: () => vault.prefs(),
    [VAULT_CHANNELS.setPrefs]: (patch) => {
      if (typeof patch !== 'object' || patch === null) throw new Error('That is not a Vault setting.')
      return vault.setPrefs(patch as Partial<VaultPrefs>, 'person')
    },
    [VAULT_CHANNELS.cardPhones]: () => vault.cardPhones(),
    [VAULT_CHANNELS.cardEnrol]: async (deviceId) => {
      const enrol = deps.cardEnrol?.() ?? null
      if (enrol === null) throw new Error('Phones cannot be set up here.')
      if (typeof deviceId !== 'string' || deviceId === '') throw new Error('Pick a phone.')
      return enrol.start(deviceId)
    },
    [VAULT_CHANNELS.cardEnrolConfirm]: (pendingId) => {
      const enrol = deps.cardEnrol?.() ?? null
      if (enrol === null) throw new Error('Phones cannot be set up here.')
      return enrol.confirm(typeof pendingId === 'string' ? pendingId : '')
    },
    // The lock: on is a plain switch; off needs his remove-lock fingerprint on his phone, and is reachable only here,
    // from his own window (not an app action, a device RPC or a tool).
    [VAULT_CHANNELS.lock]: (id) => vault.lock(idOf(id), 'person'),
    [VAULT_CHANNELS.unlock]: async (id) => {
      const itemId = idOf(id)
      const item = vault.get(itemId)
      if (item === null) throw new Error('There is no such vault item.')
      const proof = await confirmUnlock({ vault, phone: () => deps.phone?.() ?? null }, { id: itemId, name: item.name })
      return vault.unlock(itemId, proof)
    },
    [VAULT_CHANNELS.cardForget]: (deviceId) => {
      vault.removeCardKey(typeof deviceId === 'string' ? deviceId : '', 'person')
    },
    [VAULT_CHANNELS.importText]: (text, fileName) => importText(vault, typeof text === 'string' ? text : '', typeof fileName === 'string' ? fileName : '', 'person'),
    [VAULT_CHANNELS.importFile]: (path) => importFile(vault, typeof path === 'string' ? path : '', 'person'),
  }
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (_event, ...args) => handler(...args))
  }
}

function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !/^v_[a-f0-9]{4,24}$/.test(raw)) throw new Error('Not a vault item id.')
  return raw
}
