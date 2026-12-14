// Cross-builds install the host SDK binaries. Ship the target packages from the
// lockfile instead, with their sibling tools and licences intact.
const { createHash } = require('node:crypto')
const { mkdirSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const { packages } = require('../../package-lock.json')

module.exports = async ({ electronPlatformName, appOutDir, arch }) => {
  if (electronPlatformName !== 'win32') return
  const cpu = { 1: 'x64', 3: 'arm64' }[arch]
  if (!cpu) throw Error('Unsupported Windows engine architecture')
  const root = join(appOutDir, 'resources', 'engines')
  for (const [name, pkg, exe] of [
    ['claude', '@anthropic-ai/claude-agent-sdk', 'claude.exe'],
    ['codex', '@openai/codex', 'vendor/' + (cpu === 'x64' ? 'x86_64' : 'aarch64') + '-pc-windows-msvc/bin/codex.exe'],
  ]) {
    const { resolved, integrity } = packages['node_modules/' + pkg + '-win32-' + cpu]
    const response = await fetch(resolved)
    if (!response.ok) throw Error(resolved + ': ' + response.status)
    const input = Buffer.from(await response.arrayBuffer())
    if ('sha512-' + createHash('sha512').update(input).digest('base64') !== integrity) throw Error('Bad integrity: ' + pkg)
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    execFileSync('tar', ['-xzf', '-', '--strip-components=1', '-C', dir], { input, windowsHide: true })
    if (!existsSync(join(dir, exe))) throw Error('Missing ' + exe)
  }
}
