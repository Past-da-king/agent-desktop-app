import type { ChatItem } from '@agent/core'
import { useEffect, useMemo, useRef, useState } from 'react'

import { agent } from '../bridge'
import { parseMeta } from '../lib/meta'
import { Icon } from '../ui/Icon'
import { playLive, type LivePlayback } from './live-play'
import { seekPosition, spokenPosition, wavDurationMs } from './seek'
import { VoiceIcon } from './VoiceIcon'

const SPEEDS = [1, 1.5, 2] as const
/** One note plays at a time, like a messaging app. */
let playing: HTMLAudioElement | null = null

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** A steady pseudo-wave from the note's id, so every note has its own shape and it never jumps. */
function bars(seed: string, count: number): number[] {
  let h = 2166136261
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return Array.from({ length: count }, (_, i) => {
    h = Math.imul(h ^ (i + 1), 2246822519) >>> 0
    return 0.28 + ((h % 1000) / 1000) * 0.72
  })
}

function scriptForReading(script: string): string {
  return script.replace(/<[a-z][a-z ]{1,24}>/gi, '').replace(/\s{2,}/g, ' ').trim()
}

/** A voice note from the agent: play, scrub along the wave, speed 1x / 1.5x / 2x, and the words underneath. */
export function VoiceNote({ item, agentName }: { item: ChatItem; agentName: string }): JSX.Element {
  const meta = parseMeta(item.meta)
  const file = typeof meta['file'] === 'string' ? meta['file'] : ''
  const given = typeof meta['durationMs'] === 'number' && Number.isFinite(meta['durationMs']) ? Math.max(0, meta['durationMs']) : 0
  const audio = useRef<HTMLAudioElement | null>(null)
  const loading = useRef<Promise<HTMLAudioElement | null> | null>(null)
  const total = useRef(given)
  const disposed = useRef(false)
  const [state, setState] = useState<'idle' | 'loading' | 'playing' | 'paused' | 'missing' | 'broken'>('idle')
  const [at, setAt] = useState(0)
  const [length, setLength] = useState(given)
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1)
  const [words, setWords] = useState(false)
  const wave = useMemo(() => bars(item.id, 44), [item.id])
  // Still being spoken by a Live model (9 Dec 2026): it plays as it comes instead of after the whole note is made.
  const streaming = meta['streaming'] === true
  const liveRun = useRef<LivePlayback | null>(null)

  useEffect(
    () => () => {
      disposed.current = true
      liveRun.current?.stop()
      const el = audio.current
      if (el !== null) {
        el.pause()
        if (el.src.startsWith('blob:')) URL.revokeObjectURL(el.src)
        if (playing === el) playing = null
      }
    },
    [],
  )

  const loadOnce = async (): Promise<HTMLAudioElement | null> => {
    if (audio.current !== null) return audio.current
    setState('loading')
    const bytes = file === '' ? null : await agent.voice.noteAudio(file).catch(() => null)
    if (disposed.current) return null
    if (bytes === null) {
      setState('missing')
      return null
    }
    const fallback = wavDurationMs(new Uint8Array(bytes))
    if (fallback > 0) {
      total.current = fallback
      setLength(fallback)
    }
    const el = new Audio(URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'audio/wav' })))
    el.playbackRate = speed
    el.addEventListener('timeupdate', () => setAt(el.currentTime * 1000))
    el.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        total.current = el.duration * 1000
        setLength(total.current)
      }
    })
    el.addEventListener('ended', () => {
      setState('paused')
      setAt(0)
      el.currentTime = 0
    })
    el.addEventListener('pause', () => setState((s) => (s === 'playing' ? 'paused' : s)))
    audio.current = el
    el.preload = 'metadata'
    setState('idle')
    return el
  }

  const load = (): Promise<HTMLAudioElement | null> => {
    loading.current ??= loadOnce()
    return loading.current
  }

  useEffect(() => {
    disposed.current = false
    // A note still being spoken is not fetched whole now: that fetch would wait for its end.
    if (given <= 0 && !streaming) void load()
  }, [])

  const toggle = async (): Promise<void> => {
    // A live note: Pause holds it where it is, Play carries on (9 Dec 2026, "the ability to pause it").
    if (liveRun.current !== null) {
      if (state === 'playing') {
        liveRun.current.pause()
        setState('paused')
      } else {
        liveRun.current.resume()
        setState('playing')
      }
      return
    }
    const noteLive = agent.voice.noteLive
    if (streaming && audio.current === null && noteLive !== undefined) {
      if (playing !== null) playing.pause()
      const run = playLive(file, (name, from) => noteLive(name, from))
      liveRun.current = run
      setState('playing')
      const played = await run.finished
      if (liveRun.current === run) liveRun.current = null
      if (!disposed.current) setState('idle')
      if (played) return
    }
    const el = await load()
    if (el === null || disposed.current) return
    if (!el.paused) {
      el.pause()
      return
    }
    if (playing !== null && playing !== el) playing.pause()
    playing = el
    el.playbackRate = speed
    try {
      await el.play()
      if (!disposed.current && !el.paused) setState('playing')
    } catch {
      // The sound arrived but would not play: that is not "not on this computer".
      setState('broken')
    }
  }

  const seek = async (input: number | string): Promise<void> => {
    const el = await load()
    if (el === null || disposed.current || total.current <= 0) return
    const target = seekPosition(el.currentTime * 1000, total.current, input)
    el.currentTime = target / 1000
    setAt(target)
  }

  const nextSpeed = (): void => {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] ?? 1
    setSpeed(next)
    if (audio.current !== null) audio.current.playbackRate = next
  }

  const done = length > 0 ? Math.min(1, at / length) : 0
  const live = state === 'playing'
  // The recording is not here and no paired device could give it (11 Dec 2026): a voice note from the phone whose take
  // never reached this computer used to look broken. It still shows, says so plainly, and the words stand in for it.
  const gone = state === 'missing'
  const said = scriptForReading(item.text)
  const showWords = words || (gone && said !== '')

  return (
    <div className="vnote-wrap">
      <div
        className={`vnote${live ? ' live' : ''}${gone ? ' gone' : ''}`}
        role="group"
        aria-label={gone ? `Voice note from ${agentName}, the sound is gone` : `Voice note from ${agentName}, ${clock(length)}`}
      >
        <button
          type="button"
          className="vnote-play"
          onClick={() => void toggle()}
          disabled={state === 'missing'}
          aria-label={live ? 'Pause voice note' : 'Play voice note'}
        >
          {state === 'loading' ? <span className="vnote-spin" /> : <Icon name={live ? 'pause' : 'play'} size={22} />}
        </button>
        <div
          className="vnote-wave"
          role="slider"
          aria-disabled={gone}
          tabIndex={gone ? -1 : 0}
          aria-label="Position in the voice note"
          aria-valuemin={0}
          aria-valuemax={Math.round(length / 1000)}
          aria-valuenow={Math.round(at / 1000)}
          aria-valuetext={`${spokenPosition(at)} of ${spokenPosition(length)}`}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            const rect = event.currentTarget.getBoundingClientRect()
            void seek(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)))
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            const rect = event.currentTarget.getBoundingClientRect()
            void seek((event.clientX - rect.left) / rect.width)
          }}
          onKeyDown={(event) => {
            if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
              event.preventDefault()
              void seek(event.key)
            }
            if (event.key === ' ' || event.key === 'Enter') {
              event.preventDefault()
              void toggle()
            }
          }}
        >
          {wave.map((h, i) => (
            <i key={i} className={i / wave.length < done ? 'on' : ''} style={{ height: `${Math.round(h * 100)}%` }} />
          ))}
        </div>
        <span className="vnote-time">{gone ? 'The sound is gone' : state === 'broken' ? 'Could not play' : `${clock(at)} / ${clock(length)}`}</span>
        {gone ? null : (
          <button type="button" className="vnote-speed" onClick={nextSpeed} aria-label={`Speed ${speed} times, change`}>
            {speed}x
          </button>
        )}
      </div>
      {gone ? (
        <p className="vnote-gone">
          <Icon name="muted" size={14} />
          Recorded on another device. The recording did not come through, so there is nothing to play.
        </p>
      ) : null}
      {said === '' ? null : (
        <button type="button" className="vnote-words" aria-expanded={showWords} onClick={() => setWords((v) => !v)}>
          <VoiceIcon name="speaker" size={14} />
          {showWords ? 'Hide the words' : 'Show the words'}
        </button>
      )}
      {showWords && said !== '' ? <p className="vnote-script">{said}</p> : null}
    </div>
  )
}
