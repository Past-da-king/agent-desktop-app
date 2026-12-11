/**
 * Which accounts have a sign-in running that this app started (11 Dec 2026).
 *
 * Settings only polled the account state quickly while its OWN Sign in button was waiting, so a sign-in started from
 * the Change dialog (or from onboarding, with Settings behind it) was picked up up to a minute later, which is what made
 * the card look dead. Every place that starts a sign-in marks it here, so every row watching polls fast at once.
 */
import { create } from 'zustand'

interface SignInState {
  /** The accounts with a sign-in in flight that this app started, by account id. */
  running: Record<string, true>
  start: (account: string) => void
  done: (account: string) => void
}

export const useSignIn = create<SignInState>((set) => ({
  running: {},
  start: (account) => set((state) => ({ running: { ...state.running, [account]: true } })),
  done: (account) =>
    set((state) => {
      if (state.running[account] === undefined) return state
      const next = { ...state.running }
      delete next[account]
      return { running: next }
    }),
}))

/** True while any account of this app has a sign-in running: the account rows then read the engine state every 1.5 s. */
export function useAnySignIn(): boolean {
  return useSignIn((state) => Object.keys(state.running).length > 0)
}
