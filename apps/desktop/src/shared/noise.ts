/**
 * Delta-only (3 Dec 2026): a project chat or helper writing to the main chat only with real outcomes. A short note
 * that says nothing happened ("nothing new", "queued", "still working", "sent back") is not sent.
 */
const MAX_NOISE = 320

const OPENERS = /^(\[[^\]]*\]\s*)?(status( update)?:\s*|update:\s*|fyi:\s*)?(still\s+)?(queued|waiting (for|on) (a |the )?(free )?(slot|queue)|sent back|nothing (new|to report|changed)|no (new |further )?(changes?|updates?|news|progress)|still (working|running|in progress|going|waiting)|working on it|in progress|(i'?ve |i have )?(just )?started|on it|will (report|update))\b/i
const ANYWHERE = /\b(nothing (new|to report|has changed)|no (new )?(changes?|updates?) (since|to report|yet))\b/i
/** Anything that is an outcome, a problem or a request keeps the message. */
const SIGNAL = /\?|https?:\/\/|\b(done|finished|fixed|shipped|deployed|merged|pushed|committed|released|built|installed|sent|found|blocked|blocker|fail(ed|s|ure)?|error|broke|broken|need(s|ed)?|approv\w*|decid\w*|decision|cannot|can't|could not|passed|ready)\b/i

export function isNoiseReport(message: string): boolean {
  const text = message.trim()
  if (text === '' || text.length > MAX_NOISE) return false
  // "sent back" is itself noise, not the outcome "sent".
  if (SIGNAL.test(text.replace(/\bsent back\b/gi, ''))) return false
  return OPENERS.test(text) || ANYWHERE.test(text)
}

export const NOISE_REFUSAL =
  'Not sent: this says nothing has happened, and the main chat only takes real outcomes (what changed, what is blocked, what you need). Your card already shows your progress. Carry on, and write when there is an outcome.'
