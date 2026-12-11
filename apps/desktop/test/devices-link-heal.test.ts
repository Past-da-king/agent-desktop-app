/**
 * A link that gets itself back (11 Dec 2026): the pause between tries, and what the node does about its own network
 * when a peer is away. His PC slept at 03:44 and the link never returned, because nothing looked at the local
 * overlay and nothing knew a sleep from a peer gone for good.
 */
import { describe, expect, it, vi } from 'vitest'

import { LinkHealer, overlayHealPlan, type HealStep } from '../src/main/devices/link-heal'
import { linkPause } from '../src/main/devices/replicate'

function healer(overrides: Partial<ConstructorParameters<typeof LinkHealer>[0]> = {}): {
  healer: LinkHealer
  lines: string[]
  state: { value: string }
  ran: string[]
  woken: string[]
  said: number
} {
  const lines: string[] = []
  const state = { value: 'Running' }
  const ran: string[] = []
  const woken: string[] = []
  let said = 0
  const plan: HealStep[] = [{ file: 'tailscale', args: ['up'], label: 'tailscale up' }]
  const made = new LinkHealer({
    platform: 'win32',
    log: (line) => lines.push(line),
    proxy: () => null,
    overlayState: async () => state.value,
    plan: () => plan,
    run: async (file, args) => {
      ran.push(`${file} ${args.join(' ')}`.trim())
      state.value = 'Running'
      return { code: 0, out: '' }
    },
    resumeLinks: (reason) => woken.push(reason),
    reAdvertise: () => {
      said += 1
    },
    ...overrides,
  })
  return {
    healer: made,
    lines,
    state,
    ran,
    woken,
    get said() {
      return said
    },
  }
}

describe('the pause between tries of one link', () => {
  it('doubles, up to the cap, with jitter that never doubles the doubling', () => {
    expect(linkPause(2_000, 60_000, () => 0.5)).toBe(4_000)
    expect(linkPause(2_000, 60_000, () => 0)).toBe(3_400)
    expect(linkPause(2_000, 60_000, () => 1)).toBe(4_600)
    expect(linkPause(40_000, 60_000, () => 0.5)).toBe(60_000)
    // Never a wait of nothing, whatever the pause and the dice.
    expect(linkPause(1, 60_000, () => 0)).toBe(1_000)
  })
})

describe('looking at this computer when a peer cannot be reached', () => {
  it('a healthy overlay is left alone: the other end is the one that is away', async () => {
    const made = healer()
    const result = await made.healer.heal('unreachable', 'the PC could not be reached')
    expect(result.healed).toBe(false)
    expect(result.why).toContain('the other end')
    expect(made.ran).toEqual([])
    expect(made.said).toBe(0)
  })

  it('a wedged overlay (NoState) is restarted once and the addresses are said again, in one line each', async () => {
    const made = healer()
    made.state.value = 'NoState'
    const result = await made.healer.heal('unreachable', 'the PC could not be reached')
    expect(result.healed).toBe(true)
    expect(made.ran).toEqual(['tailscale up'])
    expect(made.said).toBe(1)
    expect(made.lines.filter((line) => line.includes('restarting it once'))).toHaveLength(1)
    expect(made.lines.filter((line) => line.includes('is back'))).toHaveLength(1)
  })

  it('not again within five minutes, and never more than three times an hour', async () => {
    let at = 1_000_000
    const made = healer({ now: () => at })
    made.state.value = 'NoState'
    await made.healer.heal('unreachable', 'first')
    expect(made.ran).toHaveLength(1)
    made.state.value = 'NoState'
    const again = await made.healer.heal('unreachable', 'second')
    expect(again.healed).toBe(false)
    expect(again.why).toContain('not again yet')
    expect(made.ran).toHaveLength(1)

    // Five minutes later it may try once more, and a third time, and then it waits for the hour.
    for (const step of [1, 2, 3]) {
      at += 6 * 60_000
      made.state.value = 'NoState'
      await made.healer.heal('unreachable', `later ${step}`)
    }
    expect(made.ran.length).toBeLessThanOrEqual(3)
  })

  it('a proxy that does not answer is a reason to look, and a computer with no restart of its own says so', async () => {
    const made = healer({
      proxy: () => ({ host: '127.0.0.1', port: 1055 }),
      proxyUp: async () => false,
      plan: () => [],
      overlayState: async () => '',
    })
    const result = await made.healer.heal('unreachable', 'the PC could not be reached')
    expect(result.healed).toBe(false)
    expect(made.lines.some((line) => line.includes('no way to restart its overlay'))).toBe(true)
  })

  it('the tailscale CLI is what a Windows or Mac computer is healed with, and Linux has none by default', () => {
    expect(overlayHealPlan('win32', {}).map((step) => step.label)).toEqual(['tailscale up', 'tailscale down', 'tailscale up'])
    expect(overlayHealPlan('darwin', {}).map((step) => step.label)).toEqual(['tailscale up', 'tailscale down', 'tailscale up'])
    expect(overlayHealPlan('linux', {})).toEqual([])
    // An operator on Linux says how, and that is the only thing that runs.
    expect(overlayHealPlan('linux', { AGENT_OVERLAY_RESTART: 'systemctl restart tailscaled' })).toEqual([
      { file: '/bin/sh', args: ['-c', 'systemctl restart tailscaled'], label: 'the declared overlay restart' },
    ])
    // The daemon's socket, when it is not the default one.
    expect(overlayHealPlan('win32', { AGENT_TAILSCALE_SOCKET: '/tmp/ts.sock' })[0]?.args).toEqual(['--socket=/tmp/ts.sock', 'up'])
  })
})

describe('a sleep is not a peer that went away', () => {
  it('minutes of quiet and then a failure: try every device at once and say hello with the new addresses', () => {
    const made = healer()
    made.healer.noteUnreachable({ peer: 'DESKTOP-MSHPVRG', reason: 'No answer', sinceLastOk: 9 * 60_000 })
    expect(made.woken).toHaveLength(1)
    expect(made.woken[0]).toContain('asleep')
    expect(made.said).toBe(1)
    expect(made.lines.some((line) => line.includes('trying every device now'))).toBe(true)
  })

  it('a failure while the link was fine a minute ago is just a failure: no wake, no command run', async () => {
    const made = healer({ overlayState: async () => 'Running' })
    made.healer.noteUnreachable({ peer: 'DESKTOP-MSHPVRG', reason: 'No answer', sinceLastOk: 40_000 })
    expect(made.woken).toEqual([])
    expect(made.said).toBe(0)
  })

  it('a network that changed under it is a wake too', () => {
    let now = ['eth0:192.168.1.36']
    const made = healer({ addresses: () => now })
    made.healer.start()
    made.healer.checkAddresses()
    expect(made.woken).toEqual([])
    now = ['wlan0:10.0.0.7']
    made.healer.checkAddresses()
    made.healer.stop()
    expect(made.woken).toHaveLength(1)
    expect(made.woken[0]).toContain('network changed')
    expect(made.said).toBe(1)
  })

  it('the power monitor says the computer woke: links tried now, addresses said again', () => {
    const made = healer()
    vi.spyOn(made.healer, 'heal').mockResolvedValue({ looked: true, healed: false, why: 'fine' })
    made.healer.wake('the computer woke')
    expect(made.woken).toEqual(['the computer woke'])
    expect(made.said).toBe(1)
    expect(made.lines.some((line) => line.includes('saying hello with this computer\'s addresses again'))).toBe(true)
  })
})
