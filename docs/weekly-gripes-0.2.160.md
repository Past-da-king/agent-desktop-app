# Weekly gripes, 3 Dec 2026 (0.2.160)

1. **Progress and stall** (`shared/progress.ts`): each card shows its last real action (commit, test, file, tool) and its age. After 10 minutes of nothing it is flagged Stalled; handed-over work with no step or answer is Not started. Linked devices read the flag on the card line.
2. **Delta only** (`shared/noise.ts`): `message_main` refuses short notes that say nothing happened. A helper cut off and going back by itself no longer pings its creator.
3. **Cards** (`main/runtime/card-alerts.ts`, `main/notify.ts`): a card from any computer alerts this desktop once, and the alert leaves when it is answered or closed anywhere. Answered, declined and closed cards fold into one line in the chat.
4. **Questions** (`main/runtime/held-answers.ts`): a fact question with a strong match in memory, his past messages or Vault item names is returned to the agent instead; `checked` sends it through. Matching is by words, so it can miss.
5. **Left behind** (`main/runtime/left-behind.ts`): worktrees, containers, volumes, images and /tmp folders its commands made and did not remove are listed on a helper's end note and a project chat's report. It reads commands, not the machine.
6. **Pauses** (`prompt_rules pause|resume`, `main/runtime/holds.ts`): a pause is a synced standing instruction; each computer tells its running helpers and chats when it arrives.

Design check: impeccable skill (craft floor), screenshots at 1440 and 390, light and dark.
