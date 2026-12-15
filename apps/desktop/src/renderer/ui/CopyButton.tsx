import { useEffect, useState } from 'react'

import { copyText } from '../lib/copy'
import { Icon } from './Icon'

/** A small copy button: says Copied for a moment after it worked. */
export function CopyButton({ text, label = 'Copy', className = '' }: { text: string; label?: string; className?: string }): JSX.Element {
  const [result, setResult] = useState<{ ok: boolean } | null>(null)
  const state = result === null ? 'idle' : result.ok ? 'done' : 'failed'
  useEffect(() => {
    if (result === null) return
    const timer = window.setTimeout(() => setResult(null), 2000)
    return () => window.clearTimeout(timer)
  }, [result])
  return (
    <button
      type="button"
      className={`copy-btn ${className}`.trim()}
      aria-label={state === 'done' ? 'Copied' : label}
      title={state === 'done' ? 'Copied' : label}
      onClick={() => {
        void copyText(text).then((ok) => setResult({ ok }))
      }}
    >
      <Icon name={state === 'done' ? 'check' : 'copy'} size={16} />
      <span aria-live="polite">{state === 'done' ? 'Copied' : state === 'failed' ? 'Could not copy' : label}</span>
    </button>
  )
}
