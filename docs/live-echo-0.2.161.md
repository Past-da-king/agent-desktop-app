# Live voice on the desktop out loud: self-echo (0.2.161, 5 Dec 2026)

Ayanda, 18:20 Sat 5 Dec 2026: on a Live call in LOUDSPEAKER the agent hears its own voice, answers itself and repeats
his words. The calls in his stored record were all the Android phone (0.15.x); this is whether the desktop has the same
defect, and what now stops it here.

## Short answer

**Present by design, and now defended.** The desktop's Live call is fully duplex: the microphone streams to Gemini while
the agent's voice plays out of the speakers, and nothing in the app compared the two. Three things followed:

| Layer | Before this build | Now |
|---|---|---|
| Capture | `renderer/voice/audio.ts:115` `getUserMedia` with `echoCancellation: true` (Chromium's canceller, a hardware and driver variable) | same, plus Chromium's own `googEchoCancellation` switches |
| Microphone stream | Every 100 ms chunk sent, sensible or not (`renderer/voice/useCall.ts:119`) | `EchoGate` (`renderer/voice/echo-gate.ts`): a chunk whose level follows the speaker is dropped |
| Transcript | `main/voice/live.ts` turned every `inputTranscription` into a `you` line, recorded and shown as his | a finished `you` line that is one of the agent's own last 8 lines, said again within 30 s, is dropped and counted |
| Barge-in | server-side: Gemini's VAD sends `interrupted`, the window flushes the player (`useCall.ts:66`) | unchanged, but our own voice no longer reaches the VAD to trigger it |

The recording (`recordings/store.ts` via `callEnd`) and the call's chat row are built from the same lines, so a dropped
line is never in either. The call row now carries `meta.echo = { transcripts, chunks }`.

## Evidence in the code (release/0.2.160, d7a1171d)

- `main/voice/live.ts:204` `realtimeInputConfig: { automaticActivityDetection: {} }` — server voice detection, so
  barge-in is Gemini's call, not the app's.
- `main/voice/live.ts:88` `audio(pcm)` sends every 16 kHz chunk as `realtimeInput`; `mute()` is only what the Mute
  button calls. `content()` (`live.ts:239`) appended every `inputTranscription` as a `you` line (`live.ts:242`), with no filter.
- `renderer/voice/audio.ts` `Player.enqueue` plays to `context.destination` (the speakers) with no reference back to
  the microphone.
- `renderer/voice/useCall.ts:119` `startCapture((pcm) => …)` sent every chunk; `Player.playing` (`audio.ts:246`) existed
  and nothing read it.
- `main/voice/service.ts` `callTranscript(lines)` fed the recording and the chat row, echo included.

## The fix

1. `renderer/voice/echo-gate.ts` (new): one 100 ms chunk against the player's level, over a one-second window, with the
   echo allowed to arrive up to two chunks late. Dropped when the two envelopes move alike (Pearson r >= 0.5) and the
   sound is not louder than the speaker's recent peak. A person talking over the top is louder and uncorrelated, so he
   always gets through: nothing is half duplex, and the microphone is never muted.
2. `renderer/voice/useCall.ts`: the gate sits in the capture callback; `hangUp` passes its count to `callEnd`.
3. `main/voice/live.ts`: `isOwnVoice()` on a finished `you` line — exact, prefix, substring, or 60% of its words in
   order, against the agent's last 8 lines within 30 s. Two-word answers ("yes", "no", "stop", "wait") always pass.
4. `main/voice/service.ts`, `main/voice/ipc.ts`, `packages/core/src/ipc.ts`, `preload/index.ts`: `callEnd(droppedChunks?)`
   so the counts land on the call row.
5. `renderer/voice/audio.ts`: echo cancellation asked for under Chromium's own names too.

## Proof

`apps/desktop/test/live-echo.test.ts`, 16 tests, no network. Red first: with the source changes stashed, 9 of the 14
app-side tests fail (transcript filter and the call record); the gate's own behaviour is covered by tests that cannot
run without the new module. A red control for the echo delay: `ECHO_LAG = 0` fails "still recognises its own voice when
the echo arrives two chunks late", `ECHO_LAG = 2` passes.

- `npx vitest run apps/desktop/test/live-echo.test.ts` 16/16
- voice and live set (`voice`, `live-echo`, `live-call-turns`, `live-handoff`, `live-return-path`, `live-peer-audio`,
  `live-dictation`) 68 passed, 1 skipped
- `npm run typecheck` (core + desktop, includes the renderer) clean

## What is not proven

Nothing here has been heard on real hardware: no call was held on his PC with speakers. The thresholds (r >= 0.5,
one-second window, two chunks of delay) are reasoned from the phone's measurements and the level scale of `pcm.ts`, not
fitted to this PC's speakers. The first real call out loud on the desktop is the test that counts, and
`meta.echo.chunks` on that call row says whether the gate is doing anything at all. Dictation while the app reads aloud
is not covered by the gate.

Nothing was installed, pushed to main, merged or tagged: branch `fix/live-echo-desktop-1205` only.
