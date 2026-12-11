/**
 * A link that gets itself back (11 Dec 2026). His PC went to sleep at 03:44 and the link never came back: the node
 * went on trying one way to it (a proxy on the PC's own network) every forty seconds all night, and the app waited
 * for an operator. This is the general class, not that morning: a computer sleeps, wakes on another network, or its
 * mesh VPN wedges, and the person who owns both ends is not there.
 *
 * Three things, none of them guessing:
 *  - A WAKE is noticed three ways: the platform's resume event (the power monitor, wired in main/index.ts), a change
 *    in this computer's own addresses (a dock, a Wi-Fi change, a VPN coming up), and a link that fails after it has
 *    been quiet for longer than any outage should be (the machine was asleep, not the peer).
 *  - On a wake the links are tried at once, from the short pause, and this node says hello again with the addresses
 *    it has now, so the other end stops trying the ones it had before.
 *  - When a link cannot be reached and this computer's own overlay looks wedged (the proxy does not answer, or
 *    Tailscale does not say Running), the overlay is restarted once, at most every few minutes and at most three
 *    times an hour, and the addresses are re-advertised. One line per heal, never a stream.
 *
 * Nothing here runs a command it was not given: the plan comes from overlayHealPlan(), which is the tailscale CLI on
 * his PC and macOS, an operator's declared restart on Linux (where the daemon is usually the system's, not ours), and
 * nothing at all when neither is there. A computer with no overlay and two direct addresses never needs it.
 */
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'

import type { SocksProxy } from './socks'

/** Why the node is looking at its own network. */
export type HealTrigger = 'unreachable' | 'wake' | 'network'

export interface HealInfo {
  /** The device that could not be reached, as the person knows it. */
  peer: string
  /** The last error, in one line. */
  reason: string
  /** How long since that link last worked, or null when it never has. */
  sinceLastOk: number | null
}

/** One command that may bring the local overlay back. */
export interface HealStep {
  file: string
  args: string[]
  /** How it reads in the log: "tailscale up". */
  label: string
}

export interface HealCommand {
  code: number | null
  out: string
}

export interface HealResult {
  looked: boolean
  healed: boolean
  why: string
}

export interface LinkHealDeps {
  platform?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  log?: (line: string, detail?: Record<string, unknown>) => void
  /** The proxy this computer's links go through, or null (devices/socks.ts devicesProxy). */
  proxy?: () => SocksProxy | null
  /** Does the local proxy accept a connection at all? */
  proxyUp?: (proxy: SocksProxy) => Promise<boolean>
  /** What the local overlay says: 'Running', 'NoState', 'unknown', or '' when there is none we can see. */
  overlayState?: () => Promise<string>
  /** Runs one command; null when it could not be run at all. */
  run?: (file: string, args: string[], timeoutMs: number) => Promise<HealCommand | null>
  /** The commands that restart the local overlay, in order. Empty: this computer cannot heal it. */
  plan?: () => HealStep[]
  /** The built-in overlay helper (agent-net), if this computer runs one: restart it when it is wedged. */
  restartHelper?: () => boolean
  /** Say hello again with this node's addresses (DevicesService.reAdvertise). */
  reAdvertise?: () => void
  /** Try every link now, from the short pause (Replicator.resumeAll). */
  resumeLinks?: (reason: string) => void
  /** This computer's own addresses, for noticing a change (tests pass their own). */
  addresses?: () => string[]
}

/** A heal is tried at most this often ("no more than once every few minutes"). */
export const HEAL_MIN_MS = 5 * 60_000
/** And at most this many times in an hour, however many links fail. */
export const HEAL_MAX_PER_HOUR = 3
/** One command gets this long before the next is tried: a wedged CLI hangs its own output. */
const STEP_MS = 12_000
/** A proxy that does not answer a connection this fast is not there. */
const PROXY_PROBE_MS = 1_500
/** How often this computer's own addresses are looked at, when the healer runs. */
export const ADDRESS_CHECK_MS = 15_000
/**
 * A link that fails after being quiet this long is a machine that slept, not a peer that went away: any real outage
 * shorter than this would have been noticed by a pass in between.
 */
export const WAKE_GAP_MS = 5 * 60_000

/** The addresses this computer holds now, sorted and without the ones that never carry a device (loopback, link-local). */
export function addressSignature(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out: string[] = []
  for (const [adapter, list] of Object.entries(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.internal) continue
      if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue
      if (entry.address.toLowerCase().startsWith('fe80')) continue
      out.push(`${adapter}:${entry.address}`)
    }
  }
  return out.sort()
}

/** True when the local proxy accepts a connection (a closed port means the overlay behind it is gone). */
export function proxyListening(proxy: SocksProxy, timeoutMs = PROXY_PROBE_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (answer: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(answer)
    }
    const socket = connect({ host: proxy.host, port: proxy.port })
    const timer = setTimeout(() => done(false), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.on('error', () => undefined)
  })
}

/** The tailscale CLI this computer would run: AGENT_TAILSCALE_CLI, else `tailscale` on PATH. */
export function overlayCli(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const given = env['AGENT_TAILSCALE_CLI']?.trim()
  if (given !== undefined && given !== '') return given
  return platform === 'win32' ? 'tailscale.exe' : 'tailscale'
}

/** `--socket=<path>` when this computer's daemon keeps its socket somewhere other than the default. */
function socketArgs(env: NodeJS.ProcessEnv): string[] {
  const socket = env['AGENT_TAILSCALE_SOCKET']?.trim()
  return socket === undefined || socket === '' ? [] : [`--socket=${socket}`]
}

/**
 * The commands that may bring the local overlay back, in the order worth trying. His PC and a Mac: the CLI (a wedge
 * in NoState is what `tailscale up` fixes, and `down` then `up` is the next thing to try). Linux: nothing by default,
 * because the daemon is usually the system's and not ours to restart; an operator says how with AGENT_OVERLAY_RESTART,
 * a shell command that restarts the proxy this node was pointed at.
 */
export function overlayHealPlan(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): HealStep[] {
  const declared = env['AGENT_OVERLAY_RESTART']?.trim()
  if (declared !== undefined && declared !== '') return [{ file: '/bin/sh', args: ['-c', declared], label: 'the declared overlay restart' }]
  if (platform !== 'win32' && platform !== 'darwin') return []
  const cli = overlayCli(platform, env)
  const base = socketArgs(env)
  return [
    { file: cli, args: [...base, 'up'], label: 'tailscale up' },
    { file: cli, args: [...base, 'down'], label: 'tailscale down' },
    { file: cli, args: [...base, 'up'], label: 'tailscale up' },
  ]
}

/** Runs one command with a deadline, giving back its exit code and the start of its output; null when it did not run. */
export function runCommand(file: string, args: string[], timeoutMs: number): Promise<HealCommand | null> {
  return new Promise<HealCommand | null>((resolve) => {
    let settled = false
    const done = (answer: HealCommand | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(answer)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      done(null)
      return
    }
    let out = ''
    const collect = (chunk: Buffer): void => {
      if (out.length < 2000) out += chunk.toString('utf8')
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
      done({ code: null, out: `${out} (no answer in ${Math.round(timeoutMs / 1000)} s)` })
    }, timeoutMs)
    timer.unref?.()
    child.once('error', () => done(null))
    child.once('exit', (code) => done({ code, out: out.trim() }))
  })
}

/** The local overlay's backend state from `tailscale status --json`: Running, NoState, 'unknown' or '' (none here). */
export async function overlayBackendState(
  run: (file: string, args: string[], timeoutMs: number) => Promise<HealCommand | null> = runCommand,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const result = await run(overlayCli(platform, env), [...socketArgs(env), 'status', '--json'], 8_000)
  // The CLI is not here at all: this computer has no overlay we can look at, and nothing to heal.
  if (result === null) return ''
  try {
    const value = JSON.parse(result.out) as { BackendState?: unknown }
    return typeof value.BackendState === 'string' && value.BackendState !== '' ? value.BackendState : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** "12 s", "3 min": how long ago something was, for one line of log. */
function ago(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 90) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} min`
  return `${Math.round(minutes / 60)} h`
}

export class LinkHealer {
  private lastHealAt = 0
  private heals: number[] = []
  private busy = false
  private timer: ReturnType<typeof setInterval> | null = null
  private signature: string[] = []
  private lastLook = ''

  constructor(private readonly deps: LinkHealDeps = {}) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private log(line: string, detail?: Record<string, unknown>): void {
    this.deps.log?.(line, detail)
  }

  /** Watches this computer's own addresses, so a dock or a Wi-Fi change is a wake too. */
  start(): void {
    if (this.timer !== null) return
    this.signature = (this.deps.addresses ?? addressSignature)()
    this.timer = setInterval(() => this.checkAddresses(), ADDRESS_CHECK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  /** Look at this computer's own addresses once (start() does it every ADDRESS_CHECK_MS). */
  checkAddresses(): void {
    const next = (this.deps.addresses ?? addressSignature)()
    const before = this.signature
    this.signature = next
    if (before.length === 0 || next.join(',') === before.join(',')) return
    // A network came up, went away or changed: the addresses other devices know may be wrong now.
    this.wake('this computer\'s network changed')
  }

  /**
   * The computer woke, or its network changed: try every link at once from the short pause, say hello again with the
   * addresses it has now, and look at the local overlay once.
   */
  wake(reason: string): void {
    this.deps.resumeLinks?.(reason)
    this.deps.reAdvertise?.()
    this.log(`devices: ${reason}; trying every device now and saying hello with this computer's addresses again`)
    void this.heal('wake', reason).catch(() => undefined)
  }

  /** A link just stopped working. The peer may be asleep, or this computer's own way out may have gone with it. */
  noteUnreachable(info: HealInfo): void {
    const since = info.sinceLastOk
    if (since !== null && since >= WAKE_GAP_MS) {
      // Nothing was heard for minutes and the first try after that failed: the machine slept, it did not lose a peer.
      this.wake(`nothing was heard from ${info.peer} for ${ago(since)}, so this computer was asleep`)
      return
    }
    void this.heal('unreachable', `${info.peer} could not be reached: ${info.reason}`).catch(() => undefined)
  }

  /**
   * Looks at the local overlay and, when it is the thing that is broken, restarts it once. Never on a guess: a peer
   * that is simply away (a laptop closed, a phone off) is left alone, and the links go on trying.
   */
  async heal(trigger: HealTrigger, cause: string): Promise<HealResult> {
    if (this.busy) return { looked: false, healed: false, why: 'already looking at the network' }
    this.busy = true
    try {
      const health = await this.health()
      this.lastLook = health.line
      if (!health.broken) {
        return { looked: true, healed: false, why: `the local overlay looks fine (${health.line}), so the other end is the one that is away` }
      }
      const at = this.now()
      const recent = this.heals.filter((each) => at - each < 3_600_000)
      if (at - this.lastHealAt < HEAL_MIN_MS || recent.length >= HEAL_MAX_PER_HOUR) {
        const waited = this.lastHealAt === 0 ? 'never' : ago(at - this.lastHealAt)
        return { looked: true, healed: false, why: `the overlay here is not running (${health.line}) but it was restarted ${waited} ago, so not again yet` }
      }
      this.lastHealAt = at
      this.heals = [...recent, at]
      this.log(`devices: ${cause}; the local overlay is not running (${health.line}), restarting it once`)
      let did = false
      if (this.deps.restartHelper?.() === true) did = true
      if (!did) {
        const plan = (this.deps.plan ?? (() => overlayHealPlan(this.deps.platform, this.deps.env)))()
        if (plan.length === 0) {
          this.log('devices: this computer has no way to restart its overlay that this app owns, so it is trying every address it holds instead')
          return { looked: true, healed: false, why: 'no restart this app may run here' }
        }
        const run = this.deps.run ?? runCommand
        for (const step of plan) {
          const result = await run(step.file, step.args, STEP_MS)
          if (result === null) {
            this.log(`devices: could not run ${step.label}: it is not on this computer`)
            continue
          }
          this.log(`devices: ran ${step.label} (exit ${result.code ?? 'none'})${result.code === 0 ? '' : `: ${result.out.slice(0, 160)}`}`)
          const after = await this.health()
          if (!after.broken) {
            did = true
            break
          }
        }
      }
      const after = await this.health()
      if (did && !after.broken) {
        this.log(`devices: the local overlay is back (${after.line}); saying hello again with this computer's addresses`)
        this.deps.reAdvertise?.()
        this.deps.resumeLinks?.('the local overlay was restarted')
        return { looked: true, healed: true, why: after.line }
      }
      this.log(`devices: the local overlay still does not look right (${after.line}); the links keep trying every address they hold`)
      return { looked: true, healed: false, why: after.line }
    } finally {
      this.busy = false
    }
  }

  /** Whether this computer's own way out looks broken: the proxy does not answer, or Tailscale does not say Running. */
  async health(): Promise<{ broken: boolean; line: string }> {
    const proxy = this.deps.proxy?.() ?? null
    const proxyUp = proxy === null ? null : await (this.deps.proxyUp ?? ((each: SocksProxy) => proxyListening(each)))(proxy)
    const state = await (this.deps.overlayState ?? (() => overlayBackendState()))()
    const parts: string[] = []
    if (proxy !== null) parts.push(`the proxy ${proxyUp === true ? 'answers' : 'does not answer'}`)
    if (state !== '') parts.push(`tailscale says ${state}`)
    if (parts.length === 0) parts.push('no proxy and no overlay on this computer')
    const broken = (proxy !== null && proxyUp === false) || (state !== '' && state !== 'Running' && state !== 'unknown')
    return { broken, line: parts.join(', ') }
  }

  /** What the last look said, for a status line or a test. */
  status(): { line: string; lastHealAt: number; healsLastHour: number } {
    const at = this.now()
    return { line: this.lastLook, lastHealAt: this.lastHealAt, healsLastHour: this.heals.filter((each) => at - each < 3_600_000).length }
  }
}

/**
 * The healer this node is running (attach.ts makes it while Devices is on). The power monitor in main/index.ts says
 * "the computer woke" through noteDevicesResume; the headless node, which has no power monitor, notices a wake from a
 * quiet link (LinkHealer.noteUnreachable) and from its own addresses changing.
 */
let current: LinkHealer | null = null

export function setDevicesHealer(next: LinkHealer | null): void {
  current = next
}

export function devicesHealer(): LinkHealer | null {
  return current
}

/** The computer woke (powerMonitor 'resume', a screen unlock after a long sleep): try the links and look at the network. */
export function noteDevicesResume(reason = 'the computer woke'): void {
  current?.wake(reason)
}
