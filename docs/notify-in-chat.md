# A notification is never the only copy of a message (7 Dec 2026)

Ayanda got "The first Android test build is ready for you to try: LondaCorp Site Diary 1.3.8" as a phone notification,
and it was nowhere in his chat: the note had been sent with `notify_user` from a background run, and a notification wrote
no row. The shade held the only copy of a message he then could not find. Two more ways the same thing happened:

- a reply to another agent is a **background** row, folded out of the phone's conversation. The phone still rang for it,
  so the notification announced a message the chat did not show;
- a file the agent sent landed in Downloads with a notification, and never appeared in the conversation at all.

## The rule

**The chat is the record.** Every note the agent sends is an agent row in the main chat first (which replicates to every
device), and only then does a notification ring. The notification points at that row, so tapping it opens the chat at the
message the shade showed.

## Where it is done

- `runtime/runner.ts`, `notePerson`/`recordNote`: `ctx.notify` writes the words as an agent row in the main chat
  (`visibility: foreground`, `notify: true`) before it rings, and does so even when notifications are switched off. Words
  the chat already has (the reply a turn just said, then `notify_user` with the same text) are not written twice.
- `devices/device-tools.ts`, `withDeviceArg`: a `notify_user` that will ring on another device (his phone) records the row
  here first, through `ToolContext.recordNote`, so the phone's copy of the message is on its way before the shade shows it.
- Phone `remote/Background.kt` + `RemoteSession.newestAgentWords`: the reply notification announces only words the chat
  actually draws, so a folded background reply cannot ring.
- Phone `agent/NoteRows.kt`: the phone's own `notify_user` writes the message first, then `AndroidPhone.notifyAt` rings with
  the row's id (the tap opens the chat there; `MainActivity` reads `item`).
- Phone `remote/FileCards.kt`: a file the agent sends keeps a copy inside the app and gets an `activity` row whose
  `meta.file` the chat draws as a file card (Open, or Save to Downloads). The row is marked `keepLocal`, because the
  computer has no such row and a full read from it would otherwise take the card away.

## Tests

- `apps/desktop/test/notify-row.test.ts` (6): the note is a row and then a ring, once, foreground, carrying its id; a note
  routed to the phone is recorded before it is dispatched.
- Phone `NoteInChatTest` (5): a note from a background run is a message in the chat and its notification opens that row;
  one note is not written twice; a sent file is a card in the chat.
- Phone `BackgroundReplyNotificationTest` (2): a reply to another agent does not ring; the newest reply the chat shows is
  the one announced.

Red before the fix: 5 of 6 desktop tests and 3 of the 7 phone tests fail with the old behaviour.
