# Rules for agents working in this repo

This is the Agent desktop app and the headless server node (same code, built two ways). The Android app lives in
the separate repo Past-da-king/agent. `PLAN.md` is the original architecture; the code is the source of truth now.

## How to work
1. Branch from the integration branch, never commit straight to it. One change per branch.
2. Work in small steps. After each step run `npm run typecheck` (from the repo root). Fix errors before moving on.
3. Run the tests your change touches (`npx vitest run apps/desktop/test/<file>`), then the full `npm test` before you push.
4. Every release is cut from the integration branch after the branch is merged, never from a side branch, so no
   fix lives only on a device.

## Hard rules
- TypeScript strict. No `any` unless a comment says why. No `// @ts-ignore`.
- Nothing is hardcoded to anyone's infrastructure: no personal URLs, emails, IPs, keys, hostnames. The sync server URL is
  a user setting (default empty). Example values in tests use `http://127.0.0.1:<port>` of a local fake server.
- Never log, print or persist an API key or token anywhere except the secrets module. Never put them in the renderer.
- No emoji anywhere (UI, copy, code comments, commits). No em dashes in UI copy. Plain, warm words.
- No text under 12px in the UI, except the 11px uppercase eyebrow. Text must have 4.5:1 contrast in light and dark.
  Use the CSS tokens from the mockup; never invent colours.
- Do not use `alert`, `confirm` or `prompt` in the UI. Build real dialogs.
- Every button must do something real or be visibly disabled with a "Coming soon" tooltip. No dead buttons.
- The renderer talks to the main process ONLY through `window.agent` (see `packages/core/src/ipc.ts`). No `require`,
  no Node APIs, no direct network calls to AI providers from the renderer. `nodeIntegration` is false, `contextIsolation` is true.
- All network calls to AI providers and the sync server happen in the main process (or in `@agent/core` called from it).
- Prefer boring, small, readable code. Match the style of files already in the repo.
- Do not add dependencies that are not listed in `PLAN.md` without a one-line justification in your report.
- Tests: vitest. Core logic gets unit tests. Do not mock what you can run for real (a local fake HTTP server beats a mocked fetch).
- If something in the plan is impossible or wrong, do the closest sensible thing, and record it in your report. Never silently skip.
