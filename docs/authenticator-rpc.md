# Authenticator paired-device RPC

Call as a paired phone or tablet with the screen role, on the same node for the whole flow. Arguments are a one-element RPC argument array containing the object below. Accept codes only from the node the phone is paired to.

## Signing and enrollment

Use an access-controlled P-256 private key requiring biometrics for every signature. For iOS use Secure Enclave with private key usage and the current biometric set. Disable authentication reuse. Export the public key as standard Base64 of DER SubjectPublicKeyInfo (SPKI). For an iOS 65-byte X9.63 uncompressed point, prepend the hex bytes `3059301306072a8648ce3d020106082a8648ce3d030107034200`. Sign the exact UTF-8 bytes returned as the `challenge` JSON string with ECDSA SHA-256. Send standard Base64 of the ASN.1 DER signature. CryptoKit uses `signature(for: Data(challenge.utf8)).derRepresentation`. Do not reserialize the challenge or use a raw signature.

An Android key already enrolled in the Vault works without another enrollment. First-time Authenticator enrollment uses `vault.totp.enrol [{}]`, returning `{challenge}`. The text is `agent-vault-gate-enrol-v1\n` followed by canonical JSON containing `v`, `deviceId`, `issuedAt`, and `nonce`. The unpadded Base64url nonce is opaque and single-use. Check the device ID before signing. Submit `vault.totp.enrol [{nonce, publicKey, signature}]` on the same node. Show the setup code while the node awaits approval on another linked device. The enrolling phone cannot approve its own enrollment. Compute SHA-256 of the DER SPKI, read the first four bytes as an unsigned big-endian integer modulo 1,000,000, then pad with zeros and group 3+3. Use a request timeout of at least 125 seconds. Success returns `{enrolled:true}` after enrollment approval. An Authenticator-only enrollment does not grant payment, Vault reveal, or Vault unlock authority. The client must retain its private key between app launches.

## Unlock, refresh and locked accounts

Call `vault.totp.list [{}]`. The node replies with `{needsEnrolment:true}` or `{challenge}`. Validate the prefix `agent-vault-gate-v1\n`, kind `use`, host `Authenticator`, fields `["totp"]`, action `authenticator-list`, and item ID `authenticator`. After signing, call `vault.totp.list [{nonce,signature}]`. The exact response is an array of `{id,ref,name,issuer,account,code,period,remaining_s,digits}`. Codes are strings and can begin with zero. The node serves a fresh calculation with each request.

Reuse the successfully signed nonce for up to five minutes via `vault.totp.list [{session:nonce}]`. This session has a fixed expiry and is bound to the same paired device and enrolled key. If the reply carries a new challenge, the user must unlock again. Drop the session and displayed codes when closing the screen or backgrounding. Missing, invalid and expired proof never returns codes.

A biometric-locked account has an empty code in the main list. Start its separate proof with `vault.totp.list [{ref}]` and complete with `vault.totp.list [{ref,nonce,signature}]`. The signed challenge names the exact item and uses the same `authenticator-list` action. The response is a singleton array, and the proof is spent. Never refresh a locked code using the general session.

## Changes

- `vault.totp.add [{uri,session}]` accepts an `otpauth://totp/…` link or a Google Authenticator `otpauth-migration://offline?data=…` export. The session is the nonce that unlocked the list. One account returns `{ref,name}`. A multi-account export returns an array of that shape. Never log the arguments.
- `vault.totp.remove [{ref}]` issues a challenge. Show the named account and explicit removal confirmation before prompting for biometrics. Validate action `authenticator-remove`, then send `vault.totp.remove [{ref,nonce,signature}]`. Success returns `{ref}`. The signed approval is single-use and bound to the account and its revision. Other fields on existing Vault logins are retained.
- `vault.totp.rename [{ref,name}]` issues a challenge with action `authenticator-rename` and the proposed name in `purpose`. Send `vault.totp.rename [{ref,name,nonce,signature}]` after approval. Success returns `{ref,name}`.

Challenges expire after at most two minutes. Verify the action and displayed account before signing. No endpoint returns a setup URI or seed.

## Paired mobile refresh (node 0.2.204)

- `vault.totp.list [{paired:true}]` returns the normal account array on a paired Android or iOS screen device without enrollment or a challenge. Legacy calls and account-specific unlocks retain their existing proof requirements.
- Each unlocked row also includes `next_code`, computed for the immediately following period from the same clock sample. Advance the display at `remaining_s` and refresh before the second period expires. Clear expired codes if refresh fails. For individually locked rows both code fields are empty. Per-account signed reveal returns only the current code.
- `vault.totp.add [{uri,paired:true}]` accepts the same input and returns the same shape as the existing session-authorized call. `paired:true` applies only to add and untargeted list. Rename and remove still require their existing item-bound proof.
