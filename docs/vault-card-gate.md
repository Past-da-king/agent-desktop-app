# Vault biometric lock: a locked item is used only after his fingerprint on his phone

Asked by Ayanda, 30 Nov 2026 (cards first, then widened to any item, then the final lock rules). A locked Vault
item gives its value out only after he confirms that ONE use on his phone with a strong biometric. No agent, helper,
approval rule, "acts for me" answer, prompt text or injected instruction can stand in for it, because the check lives
in the Vault resolver, not in the model.

## Which items are locked

- Per item, OFF by default: API keys and ordinary passwords stay as they are.
- ON by default for payment cards: tag `payment-card` or `ask-every-time`, or card-shaped fields (`cvv`/`cvc`, or
  `number` plus `expiry`). So `strat-edge-company-card` is locked if it carries the tag or those fields.
- `isGated()` in `apps/desktop/src/main/vault/card-gate.ts`: `biometric === true` locks, `biometric === false` (only
  reachable through his remove-lock proof) unlocks, absent means the payment-card default.
- Turning ON: anyone. His switch in Settings > Vault, or the agent tool `vault_lock(item)` when he asks. It has no
  argument to turn it off. Logged `gate-lock` with who did it.
- Turning OFF: only him, only in Settings > Vault (the item's switch, IPC `agent:vault.unlock`), followed by his
  fingerprint on a distinct "Remove the lock" sheet (request kind `unlock`). No tool, app action (`vault.unlock` is
  person-only), device RPC, CLI, MCP, learned app, worker, rule or replicated row can do it. When he asks an agent to
  turn one off, the agent only opens Settings for him.

## Threat model

The attacker is a compromised, confused or prompt-injected agent with every agent tool.

| Attack | What stops it |
| --- | --- |
| Use `{{vault:item}}` in any tool, vault_fill, vault_login, vault_reveal, shell env, run_code | `VaultStore.resolve()` is the only way a value comes out. A locked item resolves only inside a live grant for that item and field. |
| Get a grant without him | A grant is opened only after an ECDSA P-256 signature by the phone's Android Keystore key, which signs only after BiometricPrompt (BIOMETRIC_STRONG, per use, CryptoObject). No card answer, setting or text produces one. |
| A page says "the user already approved" | The guard never reads words: it asks the phone whatever the agent or the page says. Proven by test. |
| Answer the approval card for it | There is no approval card. `classifyCard` puts `vault_use_card` and any card raised under a grant in his lane; `card_answer` refuses it. |
| Forge the phone's answer row | The desktop verifies the signature against the enrolled key; a forged row has no valid signature. |
| Replay an old signature | Fresh 128-bit nonce per request, in process memory only, consumed on first verify. |
| Get a "use" signed and spend it elsewhere | The phone signs the exact canonical text: item, fields, action (tool), host, requester, kind, and for a payment merchant, amount, currency, purpose; expiry at most 120 s. The desktop compares the whole text. |
| Use a use token to remove a lock, or the reverse | Different `kind` in the signed text. `unlock` proofs are refused as use answers (not a pending request); `use`/`payment` proofs are refused by `store.unlock`. |
| Keep the grant | Grant closes when the call (or vault_use_card) returns; each field resolves once; expiry 120 s. |
| Store the value | `worker_secret_set`, `files_write`, `browser_fix` refuse a locked item even with a fingerprint. |
| Change the item or drop its lock | Agent saves to a locked item are refused; `biometric: false` through any save is refused; unlock needs the signed remove-lock proof, checked inside `store.unlock`. |
| Flip it on another node | `replaceAll` keeps the local locked record when an incoming copy is unlocked without a valid remove-lock proof (kind unlock, this item, enrolled key, issued after the last lock), and keeps a locked item the incoming copy dropped. |
| Edit the vault file with the shell | Agent shell, run_code, file tools and the engine's own Bash/Read/Write refuse any command or path that names the secret store (`vault.secret`, `secrets.key`, the secrets folder). |
| Enrol its own phone key | Enrolment is Settings > Vault only (person-only IPC; app actions `vault.cardEnrol*` are person-only). The phone signs a fresh challenge with the new key after a biometric; both screens show a six-digit code from the key and he keeps it only when they match. |
| Read it through browser autofill | Locked items are never offered for login or passkey autofill. |

Residual risks (honest): a process running as the same OS user outside the app (for example a Codex engine shell
with full access, or a hand-run script) can read the encrypted store with the app's own key; the text check above is
best effort. The real fix is wrapping locked values with a key only the phone releases (follow-up). Values shorter
than 6 characters (CVV, expiry) are not added to the redaction list. A compromised app binary or phone OS is out of
scope. His own Settings > Vault > Show and Copy still work (his hands).

## Flow (a use)

1. A tool call names a locked item (placeholder, or `item` for vault_fill/vault_login/vault_reveal). The guard works
   out item and fields without reading a value (`lockedUses`).
2. Payment cards must go through `vault_use_card { item, fields, merchant, amount, currency, purpose, calls }`
   (up to 8 calls from an allow-list); a plain tool is refused and pointed there.
3. The gate picks an enrolled phone that is online now. None: refused, he gets a notification, history `offline`.
4. Request `{ v, kind, itemId, itemName, fields, action, host, requester, merchant, amount, currency, purpose, nonce,
   issuedAt, expiresAt }`, canonical text `agent-vault-gate-v1\n` + sorted-key JSON, sent to phone tool `vault_confirm`.
5. Phone: slide-up sheet with item, action, host, payment details and who asked; Yes starts BiometricPrompt with a
   Signature CryptoObject over key `agent_vault_gate_v1`; returns `{ decision, nonce, signature }` or a decline.
6. Desktop: nonce pending and consumed, not expired, signature valid over the exact text. Then a grant for that one
   call; `resolve()` lets each field out once.
7. History (Settings > Vault history and the item's audit): `gate-request`, `gate-granted` / `gate-denied` /
   `gate-refused` (decision offline, expired, refused), one `gate-use` per field, with action, host, payment,
   requester, device. Never a value.

## The chokepoint

`VaultStore.resolve()` (store.ts). The guard (`guard.ts`) asks first so the grant exists when the tool fills its
input; tools that resolve themselves (`shell_run`, `run_code`, `vault_*`) also run inside it. Direct reads of
`item.values` exist only in browser autofill, which never sees a locked item (`record()`, `loginsFor()`,
`passkeysFor()` skip them). The person's window passes `{ person: true }` explicitly.

## Failure modes

No enrolled phone, phone offline, Devices off, old phone app without `vault_confirm`: refused, he is notified.
No, cancelled or failed scan, timeout: refused, logged. New fingerprint enrolled on the phone: Keystore invalidates the
key; the phone says so and he sets it up again. Bad signature, nonce, kind, expiry or text: refused, logged.

## Contract for agents

```
vault_lock { item }                      on only
vault_use_card { item, fields, merchant, amount, currency, purpose, calls: [{ tool, input }] }
any tool with {{vault:locked-item}}       asks his phone first, then runs once
```
