# Main chat audience

A model reply inherits the audience of its input. Project/helper/desk/routine messages and replies to them are background by default. This includes notes consumed during a running session. A person message restores the foreground audience. The runtime stores `meta.replyTo` and `meta.visibility`, including across a resumed lease.

When a background turn has a real result, decision or problem to tell the person, the main agent uses `message_user { text }`. That writes one agent message with `meta.userFacing: true` and foreground visibility. It must not repeat that message in its background final reply. The tool is refused outside the main agent's main chat.

Old main-chat replies without audience metadata inherit the preceding input's audience. Classification uses sender metadata/envelopes, never a phrase blacklist. Empty agent text is omitted. Tool calls keep the existing presentation. The main chat has no background-updates pill. Settings > Show background agent messages still reveals background history explicitly. Other chats retain their existing filters and pill.

Proof: the real 18-row excerpt around “Correct, one deployer only.” was replayed through the actual renderer before/after at 1440 and 390, light and dark. Before: unwanted reply and background pill. After: neither; four activities remain in the existing “Used 4 tools” row. Settings on/off, zero horizontal overflow, and no page errors verified. Screenshots and source history stay outside git in Downloads/agent/main-chat-only-proof. Impeccable refinement and UX pass: preserved typography, spacing, tokens, composer, and navigation; only the main conversation's audience changed.
