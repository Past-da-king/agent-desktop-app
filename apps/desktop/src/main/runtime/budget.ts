/**
 * The main agent's hard cap on tool calls (8 Dec 2026, his rule: "at most 5 tool calls per turn; beyond that it must
 * spawn helpers"). Ported in spirit from `Budgeted` in reference/phone/AgentRuntime.kt.
 *
 * Every call counts, memory and tasks included, and so do the hand-off tools themselves. Once the turn has used its
 * calls, every further call is refused with a message that says to delegate the rest. The hand-off tools (delegate and
 * the helper_* tools) are never refused: they are how the agent hands the remaining work on, and refusing them would
 * leave it nothing to do but stop with the job half done. Only the main chat's agent is capped; a project chat's agent
 * and the helpers are not. One budget per turn (runner.ts), so a new turn starts with all of them.
 */
import type { Tool } from '@agent/core'

/** The hard limit of tool calls the main agent gets in one turn. */
export const MAIN_ACTION_STEPS = 5

/** The tools that hand work on to helpers or look after them: still allowed once the cap is reached. */
export const HAND_OFF_TOOLS: ReadonlySet<string> = new Set(['delegate', 'helper_steer', 'helper_push', 'helpers_status', 'helper_stop'])

/**
 * How it answers him, not work: never counted and never refused (9 Dec 2026, his rule: "a voice note should not count
 * through actions at all ... when I ask for it, you should just respond in it").
 */
export const FREE_TOOLS: ReadonlySet<string> = new Set(['voice_note'])

/** What a refused call answers. */
export function capRefusal(max: number): string {
  return `Refused: you have used your ${max} tool calls for this turn, the main agent's hard limit. Hand the rest of this work to helpers now with delegate: put what you already know and exactly what is left in the brief. delegate and the helper_* tools still work; every other tool is refused until the next turn.`
}

export class StepBudget {
  used = 0

  constructor(readonly max: number = MAIN_ACTION_STEPS) {}

  /**
   * A new message from him (or a helper's report) reached the running turn: that is a new turn by his rule, so the
   * count starts again (9 Dec 2026: messages sent while it worked rode into one long turn whose count never reset,
   * and every action after the fifth was refused for the rest of the morning).
   */
  reset(): void {
    this.used = 0
  }

  /** Count one call. '' when it may run; the refusal when the cap is already used up (never for a hand-off tool). */
  take(name: string): string {
    if (FREE_TOOLS.has(bareName(name))) return ''
    const over = this.used >= this.max
    this.used += 1
    return over && !HAND_OFF_TOOLS.has(bareName(name)) ? capRefusal(this.max) : ''
  }
}

/** Wrap tools so every call counts against the turn's budget, and a call over the cap is refused instead of run. */
export function cappedTools(tools: Tool[], budget: StepBudget): Tool[] {
  return tools.map((inner) => ({
    ...inner,
    run: async (input, ctx) => {
      const refused = budget.take(inner.spec.name)
      return refused === '' ? inner.run(input, ctx) : refused
    },
  }))
}

/** A tool's own name, without the engine's MCP prefix (mcp__agent__delegate is delegate). */
function bareName(name: string): string {
  return name.replace(/^mcp__[^_]+__/, '')
}
