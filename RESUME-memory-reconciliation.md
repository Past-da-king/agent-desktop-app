# RESUME: memory reconciliation (paused 30 Nov 2026, ~15:45 SAST)

Paused by Ayanda. Nothing is merged, released or installed.

## Branches (all pushed to Past-da-king/agent-desktop-app, base 0.2.156 at 0e2b84d)
- `feat/memory-reconciliation`: freshness core and supersede at 564e928, done and tested, plus the reconciler WIP (2b75d93, c034dc5) fast-forwarded on top
  (33 focused tests; full suite has only the 2 failures that also fail on 0e2b84d:
  git pre-commit hook test and dictation socket timeout).
- `feat/memory-reconciler` at c034dc5 (WIP on 2b75d93): reconciler. Legacy-page inference,
  backfill that keeps verifiedAt, verdict application, simulated Phumzile case (12 focused tests at 2b75d93).
  The WIP commit adds wiring: IPC memory.reconcile.run, memory_reconcile tool, nightly schedule,
  helper integration, atomic writes, wiring test. NOT yet typechecked or fully tested.
- `feat/memory-view` at deceefb (WIP): "Needs checking" section in Memory.tsx, bridge/preload
  exposure, restore IPC, browser preview test. The seeded browser preview passed at 1440 and 390, light and dark.
  The isolated Electron test copy rendered blank; that was being diagnosed when it was paused.

## To resume
1. Reconciler: finish wiring, typecheck, full vitest, red-then-green for new tests.
2. Memory view: fix the blank Electron test copy, check by eye at 1440 and 390, light and dark.
3. Merge reconciler then view into feat/memory-reconciliation (expect conflicts in preload/index.ts,
   bridge mock/remote, shared/memory-channels.ts, memory/ipc.ts, memory/service.ts, core ipc.ts).
4. Phone repo (Past-da-king/agent): make sure the new optional memory fields are tolerated.
5. Release with the next desktop, node and phone build. Build the Windows installer only from a release
   folder with the win32-x64 engines, then send one real chat in a Windows test copy.

## Real case (checked live 30 Nov 2026)
Phumzile Motau has had an SEI login since 16 Nov 2026: user usr_t23qaesa4vln16hqel2d is linked to employee
emp_2xma9ydfboh3nnvfhmnt (E0009), status active. Read in the SEI owner browser session (GET /admin/members,
employee edit page). The bearer tokens got 403 on /api/admin/members.
Recipe in memory: "How to check a person's SEI login state (API)".