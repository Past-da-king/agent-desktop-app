import { describe, expect, it } from 'vitest'
import { newestCodex } from '../src/main/runtime/cli-host'
import { claudeTools } from '../src/main/runtime/cli-agent'
import { execFileSync } from 'node:child_process'
import { hiddenArguments, nodeVisibilityArgs } from '../src/main/runtime/safe-pipe'
import { spawnResolved } from '../src/main/runtime/spawn'
import type { spawn } from 'node:child_process'

describe('Windows process boundary', () => {
  it.each(['spawn', 'exec', 'execFile', 'fork', 'execSync', 'execFileSync', 'spawnSync'])('%s keeps callbacks, options and argv', key => {
    const callback = () => {}
    const opts = Object.freeze({ windowsHide: false, cwd: 'dir' })
    const args = ['exec', 'execSync'].includes(key) ? ['file'] : ['file', ['arg']]
    expect(hiddenArguments(key, [...args, opts, callback])).toEqual([...args, { windowsHide: true, cwd: 'dir' }, callback])
    expect(hiddenArguments(key, ['file', callback])).toEqual(['file', { windowsHide: true }, callback])
    expect(hiddenArguments(key, args)).toEqual([...args, { windowsHide: true }])
  })
  it.each(['exe', 'cmd', 'bat', 'ps1', 'com'])('cannot opt out for %s', ext => {
    const calls: unknown[] = []
    const spawnImpl = ((...args: unknown[]) => calls.push(args[2])) as unknown as typeof spawn
    spawnResolved('C:/test.' + ext, [], { platform: 'win32', windowsHide: false, spawnImpl })
    expect(calls).toEqual([expect.objectContaining({ windowsHide: true, shell: false })])
  })
  it('routes native Claude commands through the Windows shell tool', () => {
    expect(claudeTools('win32')).not.toContain('Bash')
    expect(claudeTools('win32')).not.toContain('PowerShell')
    expect(claudeTools('linux')).toContain('Bash')
  })
  it('preloads the guard before worker modules capture spawn', () => {
    const probe = `const cp = require('node:child_process')
      cp.ChildProcess.prototype.spawn = options => console.log(options.windowsHide)
      cp.spawn('no-real-command', [], { windowsHide: false })`
    expect(execFileSync(process.execPath, [...nodeVisibilityArgs('win32'), '-e', probe], { encoding: 'utf8', windowsHide: true }).trim()).toBe('true')
    expect(nodeVisibilityArgs('linux')).toEqual([])
  })
  it('uses the newer CLI and honours equal or newer overrides', () => {
    const version = (file: string) => 'codex-cli ' + file
    expect(newestCodex('0.100.1', '0.99.9', version)).toBe('0.100.1')
    expect(newestCodex('0.100.1', '0.100.2', version)).toBe('0.100.2')
    expect(newestCodex('0.100.1', 'stale', version)).toBe('0.100.1')
    expect(newestCodex('a', 'b', () => '0.100.1')).toBe('b')
  })
})
