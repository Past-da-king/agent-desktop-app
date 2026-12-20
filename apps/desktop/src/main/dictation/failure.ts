/** Provider status messages can come back as successful response text or as a phone's live caption. */
export function unusableTranscript(text: string): boolean {
  const clean = text.trim().replace(/^⚠\uFE0F?\s*/, '')
  return clean === '' ||
    /^(?:\[voice note, not transcribed\]|(?:transcription|dictation) (?:failed|error|unavailable)|(?:could not|couldn't|unable to|failed to) transcribe\b|error(?:\s+\d+)?\s*:|(?:HTTP\s+)?(?:429|503)\b|(?:individual |daily |monthly |usage )?quota (?:has been )?(?:reached|exceeded|exhausted)|(?:rate |usage |request )?limit (?:has been )?(?:reached|exceeded)|resource[_ ]exhausted|too many requests\b|resets in \d)/i.test(clean) ||
    /\b(?:quota|(?:rate|usage|request) limits?)\b[^\n]*\bresets in \d/i.test(clean)
}

export const UNTRANSCRIBED_VOICE_NOTE = '[voice note, not transcribed]'
