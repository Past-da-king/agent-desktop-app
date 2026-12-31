// Renders the built renderer (apps/desktop/out/renderer) in headless Chromium on the MOCK bridge and saves PNGs.
// Usage: node scripts/shoot.mjs [--only boot|screens|onboarding|chat|data] [--out shots]
// Exit code 1 when any page has a console error, horizontal overflow, text under 12px (11px uppercase eyebrows excepted),
// or text with contrast under 3:1 (3 to 4.5 is reported as a warning).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { execSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const arg = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt }
const only = arg('--only', 'screens')
const outDir = path.resolve(root, arg('--out', 'shots'))
fs.mkdirSync(outDir, { recursive: true })

async function loadPlaywright() {
  for (const spec of ['playwright-core']) {
    try { return await import(spec) } catch { /* try the global copy */ }
  }
  const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim()
  const cand = path.join(globalRoot, '@playwright/cli/node_modules/playwright-core/index.mjs')
  if (fs.existsSync(cand)) return import(pathToFileURL(cand).href)
  const cand2 = path.join(globalRoot, '@playwright/cli/node_modules/playwright-core/index.js')
  return import(pathToFileURL(cand2).href)
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const base = path.join(os.homedir(), '.cache/ms-playwright')
  const dirs = fs.existsSync(base) ? fs.readdirSync(base).filter((d) => d.startsWith('chromium')).sort().reverse() : []
  for (const d of dirs) {
    const p = path.join(base, d, 'chrome-linux64/chrome')
    if (fs.existsSync(p)) return p
  }
  throw new Error('No Chromium found. Set CHROME_PATH.')
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' }
function serve(dir) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    let p = path.join(dir, decodeURIComponent(u.pathname))
    if (!p.startsWith(dir)) { res.writeHead(403); return res.end() }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html')
    if (!fs.existsSync(p)) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'content-type': mime[path.extname(p)] ?? 'application/octet-stream' })
    fs.createReadStream(p).pipe(res)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

const D = { w: 1440, h: 900 }, T = { w: 1024, h: 768 }, P = { w: 390, h: 844 }
const FULL = [[D, 'light'], [D, 'dark'], [T, 'light'], [P, 'light'], [P, 'dark']]
const DESK = [[D, 'light'], [D, 'dark'], [P, 'light']]
// name, query, hash, viewports, optional keyboard action
const GROUPS = {
  boot: [['boot', '', '#/', DESK]],
  screens: [
    ['home', '?demo=1', '#/home', FULL], ['chat', '?demo=1', '#/chat', FULL], ['tasks', '?demo=1', '#/tasks', FULL],
    ['memory', '?demo=1', '#/memory', FULL], ['routines', '?demo=1', '#/routines', FULL], ['connections', '?demo=1', '#/connections', FULL],
    ['settings', '?demo=1', '#/settings', FULL],
    ['ob-signin', '', '#/onboarding/signin', FULL], ['ob-sync', '', '#/onboarding/sync', DESK], ['ob-ai', '', '#/onboarding/ai', DESK], ['ob-style', '', '#/onboarding/style', DESK],
    ['palette', '?demo=1', '#/home', [[D, 'dark'], [D, 'light']], 'Control+k'],
    ['quick', '?demo=1', '#/home', [[D, 'light']], 'Control+Shift+Space'],
  ],
  chat: [['chat-full', '?demo=1', '#/chat', DESK], ['chat-empty', '?demo=empty', '#/chat', DESK]],
  // His Live voice assistant: one collapsed call block per session (hand-offs folded inside), then opened.
  live: [['live-call', '?demo=1&live=1', '#/chat', [[D, 'light'], [D, 'dark']], null, liveFlow]],
  // The quick ask bar while a Live voice session runs: just the orb and a LIVE pill, then opened into the full bar.
  quicklive: [['quick-live', '?demo=1', '#/quick-window', [[D, 'light'], [D, 'dark']], null, quickLiveFlow]],
  // The commands the agent ran: folded rows, then the step opened with one run disclosed (long output folded).
  runs: [['runs-open', '?demo=1', '#/chat', DESK, null, runsFlow]],
  // The signed-out sign-in proof (11 Dec 2026): a signed-out Claude plan, a running sign-in for each hand-off (Claude's
  // pasted code, Codex's device code) and the API-key rows (no key, and a key the provider refused).
  signin: [
    ['signin-claude', '?demo=signin', '#/settings', FULL, null, accountsFlow],
    ['signin-codex', '?demo=signin2', '#/settings', FULL, null, accountsFlow],
  ],
  // A Vault ref in chat (ui/VaultChip.tsx): the chip, then the value it shows on one press.
  vault: [['vault-chip', '?demo=1', '#/chat', [[D, 'light'], [D, 'dark'], [P, 'light'], [P, 'dark']], null, vaultFlow]],
  // Send to another chat: the button under his newest message, the picker, then the quiet line that opens the chat.
  sendto: [
    ['send-to-result', '?demo=1', '#/chat', FULL, null, sendToFlow],
    ['send-to-setting', '?demo=1', '#/settings', DESK, null, sendToSettingFlow],
  ],
  data: [
    ['home-empty', '?demo=empty', '#/home', DESK], ['tasks-empty', '?demo=empty', '#/tasks', DESK], ['memory-empty', '?demo=empty', '#/memory', DESK], ['routines-empty', '?demo=empty', '#/routines', DESK],
    ['home-big', '?demo=big', '#/home', DESK], ['tasks-big', '?demo=big', '#/tasks', DESK], ['memory-big', '?demo=big', '#/memory', DESK], ['routines-big', '?demo=big', '#/routines', DESK],
  ],
}

async function quickLiveFlow(page, tag, vp, theme) {
  await page.evaluate(async () => { await window.__previewAgent.voice.callStart() })
  await page.waitForSelector('.qo.compact', { timeout: 5000 })
  if ((await page.locator('.qo.compact input').count()) !== 0) throw new Error('the compact bubble has an input')
  await page.waitForTimeout(900)
  await page.screenshot({ path: path.join(outDir, `quick-live-bubble-${vp.w}-${theme}.png`) })
  await page.locator('.qo-live-main').click()
  await page.waitForSelector('.qo:not(.compact) input')
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(outDir, `quick-live-expanded-${vp.w}-${theme}.png`) })
  await page.evaluate(async () => { await window.__previewAgent.voice.callEnd() })
  await page.waitForSelector('.qo:not(.live)')
  await page.waitForTimeout(200)
}

async function liveFlow(page, tag, vp, theme) {
  const blocks = page.locator('.call-row')
  await blocks.first().waitFor()
  const count = await blocks.count()
  if (count < 2) throw new Error(`expected the saved Live call and the one still going, found ${count} call blocks`)
  if ((await page.locator('.u-msg', { hasText: 'Update the EOD report' }).count()) !== 0) throw new Error('a hand-off drew as a standalone bubble')
  await blocks.first().scrollIntoViewIfNeeded()
  await page.evaluate(() => { const el = document.querySelectorAll('.call-row'); el[0]?.scrollIntoView({ block: 'center' }) })
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, `live-collapsed-${vp.w}-${theme}.png`) })
  await blocks.first().locator('.call-row-h').click()
  await blocks.last().locator('.call-row-h').click()
  await page.waitForTimeout(400)
  await page.evaluate(() => { const el = document.querySelectorAll('.call-row'); el[0]?.scrollIntoView({ block: 'start' }) })
  await page.waitForTimeout(200)
}

async function sendToFlow(page, tag, vp, theme) {
  // A message of his of our own, so the thread ends in an answered one whatever the demo holds.
  await page.evaluate(async () => { await window.__previewAgent.chat.send('Compare three phone plans under R400 and put them in a table.', [{ path: '/home/you/plans.pdf', name: 'plans.pdf', mime: 'application/pdf', size: 48200 }]) })
  const button = page.locator('.send-to-btn')
  await button.waitFor({ timeout: 20000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `send-to-button-${vp.w}-${theme}.png`) })
  // Nothing was sent on yet, so the button opens the list.
  await button.click()
  const dialog = page.getByRole('dialog', { name: 'Send to another chat' })
  await dialog.waitFor()
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(outDir, `send-to-picker-${vp.w}-${theme}.png`) })
  const first = dialog.locator('.send-to-pick').first()
  const name = await first.locator('b').innerText()
  await first.dblclick()
  await page.locator('.send-to-line.open', { hasText: `Sent to ${name}` }).waitFor({ timeout: 5000 })
  if ((await page.locator('.send-to-line').count()) !== 1) throw new Error('a double click sent it twice')
  await page.locator('.u-row').last().hover()
  await page.waitForTimeout(300)
}

async function sendToSettingFlow(page) {
  await page.getByLabel('Send button under your last message').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(200)
}

// Shoots the folded run rows first, then opens the step and the failing test run for the main screenshot.
async function runsFlow(page, tag, vp, theme) {
  const group = page.getByRole('button', { name: /Used 5 tools/ })
  await group.scrollIntoViewIfNeeded()
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('.u-msg')].find((m) => m.textContent?.includes('shop tests failing'))
    el?.scrollIntoView({ block: 'start' })
  })
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, `runs-rows-${vp.w}-${theme}.png`) })
  await group.click()
  await page.locator('.run-row', { hasText: 'npm test -- --run --reporter=verbose' }).click()
  await page.waitForTimeout(200)
  // The opened run with its long output folded, then its stderr; the main shot is the whole step from the top.
  await page.evaluate(() => document.querySelector('.run.open')?.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, `runs-fold-${vp.w}-${theme}.png`) })
  await page.evaluate(() => document.querySelector('.run.open .run-sec.err')?.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, `runs-stderr-${vp.w}-${theme}.png`) })
  await page.evaluate(() => document.querySelector('.run.open')?.closest('.tool-group')?.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(200)
}

// A Vault ref in a chat message: the chip as it reads, then pressed once, showing the value beside it.
async function vaultFlow(page, tag, vp, theme) {
  const chip = page.locator('.vc-chip').first()
  await chip.waitFor({ timeout: 5000 })
  await page.waitForFunction(() => {
    const el = document.querySelector('.vc-chip')
    return el !== null && el.getAttribute('disabled') === null && (el.textContent ?? '').trim() !== ''
  }, { timeout: 5000 })
  // The message the chip is in, centred: the thread opens at the bottom, where this one is not.
  await page.evaluate(() => {
    const chip = document.querySelector('.vc')
    const msg = chip?.closest('.a-msg') ?? chip?.closest('p') ?? chip
    msg?.scrollIntoView({ block: 'center' })
  })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `vault-chip-hidden-${vp.w}-${theme}.png`) })
  await chip.click()
  await page.locator('.vc-val').first().waitFor({ timeout: 5000 })
  await page.waitForTimeout(350)
  await page.screenshot({ path: path.join(outDir, `vault-chip-shown-${vp.w}-${theme}.png`) })
  // The second one names a field, so its chip reads "name - field": pressed too, so both are on one shot.
  const second = page.locator('.vc-chip').nth(1)
  await second.click()
  await page.locator('.vc-val').nth(1).waitFor({ timeout: 5000 })
  await page.waitForTimeout(350)
  await page.screenshot({ path: path.join(outDir, `vault-chip-shown-both-${vp.w}-${theme}.png`) })
}

const IGNORE_REQ = /fonts\.(googleapis|gstatic)\.com/

// Brings the AI accounts up under the header, so the shot is the rows themselves and not the top of Settings. Then the
// API-key rows on their own: one with no key (its field is the fix) and one whose key the provider refused.
async function accountsFlow(page, tag, vp, theme) {
  const rowWith = (label) =>
    page.evaluate((text) => {
      const rows = [...document.querySelectorAll('#set-account .srow')]
      const row = rows.find((each) => each.querySelector('.rt > b')?.textContent?.trim() === text)
      row?.scrollIntoView({ block: 'start' })
    }, label)
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#set-account .srow')]
    const first = rows.find((row) => row.querySelector('.pill'))
    first?.scrollIntoView({ block: 'start' })
  })
  await page.waitForTimeout(400)
  for (const [label, file] of [
    ['OpenCode Go', 'signin-api-nokey'],
    ['Anthropic', 'signin-api-refused'],
  ]) {
    await rowWith(label)
    await page.waitForTimeout(300)
    await page.screenshot({ path: path.join(outDir, `${file}-${vp.w}-${theme}.png`) })
  }
  // Back to the top of the accounts for the main shot.
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#set-account .srow')]
    const first = rows.find((row) => row.querySelector('.pill'))
    first?.scrollIntoView({ block: 'start' })
  })
  await page.waitForTimeout(300)
}

async function audit(page) {
  return page.evaluate(() => {
    const out = { overflow: null, tiny: [], contrast: [] }
    const de = document.documentElement
    if (de.scrollWidth > de.clientWidth + 1) out.overflow = `${de.scrollWidth} > ${de.clientWidth}`
    const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r, g, b, a } }
    const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
    const bgOf = (el) => {
      let e = el
      while (e) {
        const c = parse(getComputedStyle(e).backgroundColor)
        if (c && c.a > 0.9) return c
        e = e.parentElement
      }
      return { r: 255, g: 255, b: 255, a: 1 }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const seen = new Set()
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent?.trim()
      const el = n.parentElement
      if (!t || !el || seen.has(el)) continue
      seen.add(el)
      const cs = getComputedStyle(el)
      if (cs.visibility === 'hidden' || cs.display === 'none' || el.closest('[aria-hidden="true"], svg, script, style')) continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      const size = parseFloat(cs.fontSize)
      const eyebrow = cs.textTransform === 'uppercase' && size >= 11
      if (size < 12 && !eyebrow) out.tiny.push(`${size}px "${t.slice(0, 30)}"`)
      const fg = parse(cs.color)
      if (fg && !el.closest('[disabled], [aria-disabled="true"]')) {
        const bg = bgOf(el)
        const a = fg.a
        const mix = { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) }
        const l1 = lum(mix), l2 = lum(bg)
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        if (ratio < 4.5) out.contrast.push({ ratio: Math.round(ratio * 100) / 100, text: t.slice(0, 30) })
      }
    }
    return out
  })
}

const { chromium } = await loadPlaywright()
const dist = path.join(root, 'apps/desktop/out/renderer')
if (!fs.existsSync(path.join(dist, 'index.html'))) { console.error(`FAIL: ${dist}/index.html missing. Run npm run build first.`); process.exit(1) }
const { server, port } = await serve(dist)
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--no-sandbox'] })
const failures = [], warnings = [], report = []

async function run(name, query, hash, viewports, key, extra) {
  for (const [vp, theme] of viewports) {
    const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, colorScheme: theme, reducedMotion: 'reduce' })
    const page = await ctx.newPage()
    const tag = `${name}@${vp.w}-${theme}`
    page.on('console', (m) => { if (m.type() === 'error' && !IGNORE_REQ.test(m.text()) && !/Failed to load resource/.test(m.text())) failures.push(`${tag} console error: ${m.text().slice(0, 200)}`) })
    page.on('pageerror', (e) => failures.push(`${tag} page error: ${e.message.slice(0, 200)}`))
    page.on('requestfailed', (r) => { if (!IGNORE_REQ.test(r.url())) failures.push(`${tag} request failed: ${r.url().slice(0, 120)}`) })
    await page.goto(`http://127.0.0.1:${port}/index.html${query}${hash}`)
    await page.waitForTimeout(900)
    if (key) { await page.keyboard.press(key); await page.waitForTimeout(500) }
    if (extra) await extra(page, tag, vp, theme)
    const file = path.join(outDir, `${name}-${vp.w}-${theme}.png`)
    await page.screenshot({ path: file })
    const a = await audit(page)
    if (a.overflow) failures.push(`${tag} horizontal overflow ${a.overflow}`)
    for (const t of a.tiny.slice(0, 5)) failures.push(`${tag} text under 12px: ${t}`)
    for (const c of a.contrast) (c.ratio < 3 ? failures : warnings).push(`${tag} contrast ${c.ratio}: "${c.text}"`)
    report.push({ tag, file: path.relative(root, file), tiny: a.tiny.length, contrast: a.contrast.length })
    await ctx.close()
  }
}

// Walks the onboarding on the mock bridge using accessible names (the contract is in tasks/M5.md).
async function onboardingFlow() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => failures.push(`onboarding-flow page error: ${e.message.slice(0, 200)}`))
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) failures.push(`onboarding-flow console error: ${m.text().slice(0, 200)}`) })
  const shot = (n) => page.screenshot({ path: path.join(outDir, `flow-${n}.png`) })
  const step = async (label, fn) => { try { await fn() } catch (e) { failures.push(`onboarding-flow "${label}": ${String(e.message).split('\n')[0]}`) } }
  await page.goto(`http://127.0.0.1:${port}/index.html#/onboarding/signin`)
  await page.waitForTimeout(800)
  await step('create account tab', async () => { await page.getByRole('tab', { name: /create account/i }).click({ timeout: 4000 }) })
  await step('fill email', async () => { await page.getByLabel('Email', { exact: false }).first().fill('sam@example.test', { timeout: 4000 }) })
  await step('fill password', async () => { await page.getByLabel('Password', { exact: false }).first().fill('secret1', { timeout: 4000 }) })
  await shot('1-signin')
  await step('create account', async () => { await page.getByRole('button', { name: /^create account$/i }).click({ timeout: 4000 }) })
  await page.waitForTimeout(1500); await shot('2-sync')
  await step('sync continue', async () => { await page.getByRole('button', { name: /^continue$/i }).click({ timeout: 8000 }) })
  await page.waitForTimeout(500)
  await step('choose API key', async () => { await page.getByRole('tab', { name: /an api key/i }).or(page.getByRole('radio', { name: /an api key/i })).first().click({ timeout: 4000 }) })
  await page.waitForTimeout(300)
  await step('provider', async () => { await page.getByRole('radio', { name: /anthropic/i }).or(page.getByRole('button', { name: /anthropic/i })).first().click({ timeout: 4000 }) })
  await step('api key', async () => { await page.getByLabel('API key', { exact: false }).first().fill('sk-test-0000', { timeout: 4000 }) })
  await step('check key', async () => { await page.getByRole('button', { name: /^check key$/i }).click({ timeout: 4000 }) })
  await page.waitForTimeout(900); await shot('3-ai')
  await step('ai continue', async () => { await page.getByRole('button', { name: /^continue$/i }).click({ timeout: 4000 }) })
  await page.waitForTimeout(500)
  await step('your name', async () => { await page.getByLabel('Your name', { exact: false }).first().fill('Sam', { timeout: 4000 }) })
  await step('agent name', async () => { await page.getByLabel('Agent name', { exact: false }).first().fill('Nova', { timeout: 4000 }) })
  await shot('4-style')
  await step('open agent', async () => { await page.getByRole('button', { name: /^open agent$/i }).click({ timeout: 4000 }) })
  await page.waitForTimeout(1200); await shot('5-home')
  const home = await page.evaluate(() => location.hash)
  if (!/home/.test(home)) failures.push(`onboarding-flow: after Open Agent the route is ${home}, expected home`)
  await ctx.close()
}

try {
  if (only === 'onboarding') {
    await onboardingFlow()
  } else {
    for (const [name, query, hash, vps, key, extra] of GROUPS[only] ?? []) await run(name, query, hash, vps, key, extra)
  }
} finally {
  await browser.close(); server.close()
}
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ only, failures, warnings, report }, null, 2))
for (const w of warnings.slice(0, 30)) console.log('warn:', w)
if (warnings.length > 30) console.log(`warn: ... and ${warnings.length - 30} more (see shots/report.json)`)
if (failures.length) { for (const f of failures.slice(0, 60)) console.log('FAIL:', f); console.log(`shoot ${only}: ${failures.length} failure(s)`); process.exit(1) }
console.log(`shoot ${only}: ok, ${report.length} screenshots in ${path.relative(root, outDir)}/`)
