import { describe, expect, it } from 'vitest'
import { explainCliFailure } from '../src/main/runtime/cli-agent'

describe('Codex failure diagnostics', () => {
  it('recognises a streamed usage limit even when SDK exits after the stdin banner', () => {
    expect(explainCliFailure('codex', 'Codex Exec exited with code 1: Reading prompt from stdin...\nYou?ve hit your usage limit.')).toContain('plan has reached its limit')
  })
  it('recognises a streamed expired authentication failure', () => {
    expect(explainCliFailure('codex', 'Codex Exec exited with code 1: Reading prompt from stdin...\nworkspace routing discovery unauthorized (401)')).toContain('not signed in')
  })
  it('prefers a structured failure to unrelated stderr and ignores the banner', () => {
    const input = ['Reading prompt from stdin...', JSON.stringify({ type: 'turn.failed', error: { message: 'Model unavailable' } }), 'some other stderr'].join('\n')
    expect(explainCliFailure('codex', input)).toContain('Model unavailable')
  })
  it('does not describe the stdin banner as the cause', () => {
    expect(explainCliFailure('codex', 'Codex Exec exited with code 1: Reading prompt from stdin...')).toBe('Codex stopped without an answer.')
  })
  it('recovers an unreadable Codex session on resume', () => {
    const error = 'Codex Exec exited with code 1: Reading prompt from stdin...\\nError: thread/resume: thread/resume failed: failed to read thread: thread-store internal error: failed to read session metadata C:/Users/test/.codex/sessions/empty.jsonl'
    expect(explainCliFailure('codex', error)).toBe('SESSION_LOST')
  })
  it('does not discard a session for an unrelated metadata read error', () => {
    expect(explainCliFailure('codex', 'failed to read session metadata: permission denied')).not.toBe('SESSION_LOST')
  })

})
