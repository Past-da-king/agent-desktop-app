/** IPC channels for the Vault (main/vault). Kept apart from channels.ts so the feature adds one file. */
export const VAULT_CHANNELS = {
  list: 'agent:vault.list',
  phoneField: 'agent:vault.phoneField',
  save: 'agent:vault.save',
  remove: 'agent:vault.remove',
  reveal: 'agent:vault.reveal',
  copy: 'agent:vault.copy',
  audit: 'agent:vault.audit',
  importText: 'agent:vault.importText',
  importFile: 'agent:vault.importFile',
  prefs: 'agent:vault.prefs',
  setPrefs: 'agent:vault.setPrefs',
  // The card gate's phone set-up (docs/vault-card-gate.md): the person's window only, never an app action or RPC.
  cardPhones: 'agent:vault.cardPhones',
  cardEnrol: 'agent:vault.cardEnrol',
  cardEnrolConfirm: 'agent:vault.cardEnrolConfirm',
  cardForget: 'agent:vault.cardForget',
  lock: 'agent:vault.lock',
  unlock: 'agent:vault.unlock',
} as const

export const VAULT_EVENTS = {
  changed: 'agent:evt:vault.changed',
} as const

export const AUTHENTICATOR_CHANNELS = {
  enrol: 'agent:vault.totp.enrol',
  list: 'agent:vault.totp.list',
  add: 'agent:vault.totp.add',
  remove: 'agent:vault.totp.remove',
  rename: 'agent:vault.totp.rename',
} as const

/** Passwords tab of the phone Authenticator: logins without secrets, and a fingerprint-signed reveal. */
export const LOGIN_CHANNELS = {
  list: 'agent:vault.login.list',
  reveal: 'agent:vault.login.reveal',
} as const
