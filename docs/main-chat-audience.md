# Main chat audience

A model reply inherits the audience of its input. Project/helper/desk/routine messages and replies to them are background by default. This includes notes consumed during a running session. A person message restores the foreground audience. The runtime stores `meta.replyTo` and `meta.visibility`, including across a resumed lease.

When a background turn has a real result, decision or problem to tell the person, the main agent uses `message_user { text }`. That writes one agent message with `meta.userFacing: true` and foreground visibility. It must not repeat that message in its background final reply. The tool is refused outside the main agent's main chat.

Old main-chat replies without audience metadata inherit the preceding input's audience. Classification uses sender metadata/envelopes, never a phrase blacklist. Empty agent text is omitted. Tool calls keep the existing presentation. The main chat has no background-updates pill. Settings > Show background agent messages still reveals background history explicitly. Other chats retain their existing filters and pill.

Proof: the real 18-row excerpt around “Correct, one deployer only.” was replayed through the actual renderer before/after at 1440 and 390, light and dark. Before: unwanted reply and background pill. After: neither; four activities remain in the existing “Used 4 tools” row. Settings on/off, zero horizontal overflow, and no page errors verified. Screenshots and source history stay outside git in Downloads/agent/main-chat-only-proof. Impeccable refinement and UX pass: preserved typography, spacing, tokens, composer, and navigation; only the main conversation's audience changed.

## 8 Dec 2026: only him and his main agent

The main chat draws his messages, the main agent's replies to him (and `message_user`), the cards that need him and
the files sent to him. Everything else is background, flagged where it is written:

- `meta.visibility: 'background'` is now also written on the `activity` rows and `notice` rows of a main-chat turn that
  answers another agent (runner `audienceOf`), on a helper's own notice lines, and on the project chat's automatic task
  checks. A `send_file` step is never flagged.
- A message row from the app itself (`meta.via.from: 'system'`: a linked device's late result, an update that finished,
  an approval made elsewhere) is background, like project, helper, routine, desk, worker and main.
- Rows without a flag: `agent` and `activity` rows (not a `send_file` step) take the audience of the newest message row
  above them (`shared/sender.ts inheritsTurnAudience`). Cards, dividers, calls and reports never inherit.
- Settings > Show background agent messages still shows them, on purpose, when he turns it on.

The phone honours the same fields (remote/Sender.kt): hide a main-chat row whose `meta.visibility` is `background`
unless `meta.userFacing` is true; apply the inheritance rule above to unflagged rows; never ring for a background row.

Notifications: a project chat's agent and a helper never ring him (their `notify_user` goes to the main agent as a
background message; `devices/device-tools.ts ringsHim`), and a project chat's turn that answered the main agent is not
announced. A main-chat reply another device wrote (`DataChange.remote`, foreground) rings the PC once
(`runtime/reply-alerts.ts`).
