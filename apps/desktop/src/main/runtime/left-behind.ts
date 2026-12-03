/**
 * The "left behind" line (3 Dec 2026): what a job's own commands made (git worktrees, containers, volumes, images,
 * temp folders) and never removed, so cleanup is visible in its final report. Read from the run records of its
 * steps; it is what the commands say, not a scan of the machine.
 */
type Kind = 'worktree' | 'container' | 'volume' | 'image' | 'temp'

const WORD = String.raw`("[^"\n]+"|'[^'\n]+'|[^\s;&|<>]+)`

const strip = (value: string): string => value.replace(/^["']|["']$/g, '').replace(/\/+$/, '')

/** The words of one simple command after `start`, flags (and the values of the named flags) left out. */
function operands(rest: string, withValue: readonly string[] = []): string[] {
  const words = rest.match(new RegExp(WORD, 'g')) ?? []
  const out: string[] = []
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!
    if (word.startsWith('-')) {
      if (withValue.includes(word)) i += 1
      continue
    }
    out.push(strip(word))
  }
  return out
}

export function leftoversOf(commands: readonly string[]): Array<{ kind: Kind; name: string }> {
  const held = new Map<string, { kind: Kind; name: string }>()
  const add = (kind: Kind, name: string): void => {
    if (name !== '') held.set(`${kind}:${name}`, { kind, name })
  }
  const drop = (kind: Kind, match: (name: string) => boolean): void => {
    for (const [key, each] of held) if (each.kind === kind && match(each.name)) held.delete(key)
  }
  const same = (given: string) => (name: string): boolean => name === given || name.endsWith(`/${given}`)
  for (const command of commands) {
    for (const part of command.split(/\n|;|&&|\|\|/)) {
      const line = part.trim()
      let found: RegExpExecArray | null
      if ((found = /\bgit\b.*?\bworktree\s+add\b(.*)$/.exec(line)) !== null) add('worktree', operands(found[1]!, ['-b', '-B'])[0] ?? '')
      else if ((found = /\bgit\b.*?\bworktree\s+remove\b(.*)$/.exec(line)) !== null) for (const name of operands(found[1]!)) drop('worktree', same(name))
      else if ((found = /\bdocker\s+run\b(.*)$/.exec(line)) !== null) {
        const name = /--name[= ]([\w.-]+)/.exec(found[1]!)?.[1]
        if (name !== undefined && !/(^|\s)--rm\b/.test(found[1]!)) add('container', name)
      } else if (/\bdocker[ -]compose\b.*\sup\b/.test(line)) add('container', 'compose stack')
      else if (/\bdocker[ -]compose\b.*\sdown\b/.test(line)) drop('container', () => true)
      else if ((found = /\bdocker\s+(?:rm|container\s+rm)\b(.*)$/.exec(line)) !== null) for (const name of operands(found[1]!)) drop('container', same(name))
      else if ((found = /\bdocker\s+volume\s+create\b(.*)$/.exec(line)) !== null) add('volume', operands(found[1]!)[0] ?? '')
      else if ((found = /\bdocker\s+volume\s+rm\b(.*)$/.exec(line)) !== null) for (const name of operands(found[1]!)) drop('volume', same(name))
      else if ((found = /\bdocker\s+(?:buildx\s+)?build\b.*?\s(?:-t|--tag)[= ]([\w./:-]+)/.exec(line)) !== null) add('image', found[1]!)
      else if ((found = /\bdocker\s+(?:rmi|image\s+rm)\b(.*)$/.exec(line)) !== null) for (const name of operands(found[1]!)) drop('image', same(name))
      else if ((found = /^(?:sudo\s+)?rm\s+(.*)$/.exec(line)) !== null) {
        for (const name of operands(found[1]!)) {
          const prefix = name.replace(/\*.*$/, '')
          if (prefix.length > 5) drop('temp', (each) => each === name || each.startsWith(name.includes('*') ? prefix : `${name}/`))
        }
      }
      // Anything this line makes under /tmp.
      const made = /\b(?:mkdir|git\s+clone|cp\s+-\w*r\w*|tar\s+.*-C)\b(.*)$/.exec(line)
      if (made !== null) for (const name of operands(made[1]!)) if (/^\/tmp\/[\w.-]+/.test(name)) add('temp', name)
    }
  }
  return [...held.values()]
}

export function leftBehindLine(commands: readonly string[]): string {
  if (commands.length === 0) return ''
  const left = leftoversOf(commands)
  if (left.length === 0) return 'Left behind: nothing its commands show.'
  const shown = left.slice(0, 8).map((each) => `${each.kind} ${each.name}`)
  return `Left behind (from its commands): ${shown.join(', ')}${left.length > shown.length ? `, and ${left.length - shown.length} more` : ''}.`
}

/** The commands of step rows (meta.run.input of shell and code runs), oldest first. */
export function commandsOf(rows: ReadonlyArray<{ meta: string; createdAt: number }>): string[] {
  const out: string[] = []
  for (const row of [...rows].sort((a, b) => a.createdAt - b.createdAt)) {
    try {
      const run = (JSON.parse(row.meta) as { run?: { kind?: string; input?: string; state?: string } }).run
      if (run !== undefined && (run.kind === 'shell' || run.kind === 'code') && typeof run.input === 'string' && run.state !== 'failed') out.push(run.input)
    } catch {
      // An unreadable row has no command.
    }
  }
  return out
}
