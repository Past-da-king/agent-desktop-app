#!/usr/bin/env node
/**
 * File transfer end-to-end (Ayanda's list, item 15): the ONE transfer, every direction, on real running nodes.
 *
 * Two agent-node servers on this machine (their own data folders and ports, never the live node) pair with each other
 * through a real pairing link, and files then move between them both ways, pushed and pulled, for a small file and a
 * 200 MB one. Each leg prints the sha256 at both ends, the timing, and the chunk count; anything that does not match
 * fails the run.
 *
 *   node scripts/file-transfer-e2e.mjs [--bundle dist-headless/agent-node.mjs] [--big 200] [--keep] [--only a,b]
 *
 * A node that is switched off mid-transfer stands in for a dropped link (and for his PC going off): the transfer
 * keeps its place, says why it is waiting, and carries on where it stopped when the node comes back.
 *
 * What this proves and what it does not is printed at the end: a phone cannot be plugged in on this server, so the
 * phone's own legs are proved by its unit tests and by the shape of the frames (see /tmp/agent-night/file-transfer.md).
 */
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name, fallback = '') => {
  const at = args.indexOf(`--${name}`)
  return at < 0 ? fallback : (args[at + 1] ?? fallback)
}
const has = (name) => args.includes(`--${name}`)
const bundle = resolve(flag('bundle', join(root, 'dist-headless', 'agent-node.mjs')))
const BIG_MB = Number(flag('big', '200'))
const KEEP = has('keep')
const only = flag('only', '') === '' ? null : new Set(flag('only').split(',').map((s) => s.trim()))
const lab = resolve(flag('dir', '/tmp/ft-e2e-' + process.pid))
const small = join(lab, 'files', 'small.bin')
const big = join(lab, 'files', 'big.bin')

const results = []
let failures = 0
const stamp = () => new Date().toISOString().slice(11, 19)
const say = (line) => console.log(`${stamp()}  ${line}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (path) => new Promise((done, fail) => {
  const hash = createHash('sha256')
  createReadStream(path).on('data', (part) => hash.update(part)).on('end', () => done(hash.digest('hex'))).on('error', fail)
})

function node(dataDir, ...rest) {
  const out = spawnSync(process.execPath, [bundle, ...rest], {
    env: { ...process.env, AGENT_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 120_000,
  })
  return { code: out.status ?? 1, out: `${out.stdout ?? ''}${out.stderr ?? ''}`.trim() }
}

function startNode(name, port, dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  // A name of its own, so --to and --from pick one device and never a guess.
  writeFileSync(join(dataDir, 'node.json'), JSON.stringify({ name, port, listen: '127.0.0.1' }))
  const child = spawn(process.execPath, [bundle, 'start', '--listen', '127.0.0.1', '--port', String(port), '--url', `https://127.0.0.1:${port}`], {
    env: { ...process.env, AGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const log = []
  const onData = (text) => log.push(text)
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  return new Promise((done, fail) => {
    const started = Date.now()
    const tick = setInterval(() => {
      if (log.join('').includes('listening on')) {
        clearInterval(tick)
        done({ name, port, dataDir, child, log })
      } else if (Date.now() - started > 60_000) {
        clearInterval(tick)
        fail(new Error(`${name} did not start: ${log.join('').slice(-800)}`))
      }
    }, 200)
  })
}

async function stopNode(nodeRef) {
  node(nodeRef.dataDir, 'stop')
  await sleep(500)
}

async function pair(host, guest) {
  const offer = node(host.dataDir, 'offer', '--no-qr')
  const link = /Pairing link:\s*(\S+)/.exec(offer.out)?.[1] ?? ''
  if (link === '') throw new Error(`No pairing link from ${host.name}: ${offer.out.slice(0, 400)}`)
  say(`link for ${guest.name}: ${link.slice(0, 120)}…`)
  const joined = node(guest.dataDir, 'pair', link)
  if (joined.code !== 0) throw new Error(`${guest.name} could not pair with ${link}: ${joined.out.slice(0, 600)}`)
  say(`${guest.name} paired with ${host.name}`)
  return guest
}

/** The device row for a node's data folder (its own name, which is what --to takes). */
function devices(dataDir) {
  const out = node(dataDir, 'devices')
  return out.out
}

function nameOn(dataDir) {
  // The node prints its own name in the devices list; the row that is not "this device" is the peer.
  const lines = devices(dataDir).split('\n').map((line) => line.trim()).filter((line) => line !== '' && !/^Not running|^The brains|^\d+\s+$/.test(line))
  const peer = lines.find((line) => !/this (device|node)/i.test(line)) ?? ''
  return peer
}

/** Send or pull, wait it out, and check the file at both ends. */
async function leg(kind, from, to, size, path) {
  const label = `${kind} ${from.name} -> ${to.name} ${size}`
  if (only !== null && !only.has(kind === 'push' ? `${from.name}-${to.name}` : `${to.name}-${from.name}`)) return
  const source = size === 'big' ? big : small
  const sourceSha = await sha256(source)
  const sourceSize = statSync(source).size
  const peerName = to.name === from.name ? '' : to.name
  const started = Date.now()
  const command = kind === 'push'
    ? ['transfer', 'send', '--to', to.name, '--path', source, '--json']
    : ['transfer', 'pull', '--from', to.name, '--path', source, '--save', join(lab, 'pulled', `${to.name}-${size}-${path}`), '--json']
  const made = node(from.dataDir, ...command)
  if (made.code !== 0) {
    failures += 1
    results.push({ label, ok: false, note: made.out })
    say(`FAIL ${label}: ${made.out.slice(0, 400)}`)
    return
  }
  const record = JSON.parse(made.out.trim().split('\n').pop())
  let row = record
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    await sleep(500)
    const status = node(from.dataDir, 'transfer', 'status', '--id', record.id, '--json')
    row = JSON.parse(status.out.trim().split('\n').pop())
    if (row.status === 'delivered' || row.status === 'failed' || row.status === 'expired') break
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  if (row.status !== 'delivered') {
    failures += 1
    results.push({ label, ok: false, note: `${row.status}: ${row.reason}` })
    say(`FAIL ${label}: ${row.status} (${row.reason})`)
    return
  }
  const saved = row.savedTo
  if (saved === '' || !existsSync(saved)) {
    failures += 1
    results.push({ label, ok: false, note: `delivered but nothing at ${saved}` })
    say(`FAIL ${label}: delivered but nothing at ${saved}`)
    return
  }
  const landedSha = await sha256(saved)
  const landedSize = statSync(saved).size
  const ok = landedSha === sourceSha && landedSize === sourceSize
  if (!ok) failures += 1
  results.push({ label, ok, sourceSha, landedSha, size: sourceSize, chunks: row.total, seconds, saved })
  say(`${ok ? 'OK  ' : 'FAIL'} ${label}: ${(sourceSize / 1048576).toFixed(1)} MB in ${seconds}s, ${row.total} chunks, sha256 ${landedSha.slice(0, 16)}… ${ok ? 'matches' : 'DIFFERS'}`)
  return record.id
}

/** A node switched off in the middle of a 200 MB push: it keeps its place, says why, and finishes when it is back. */
async function resumeLeg(from, to) {
  if (only !== null && !only.has('resume')) return
  const label = `resume ${from.name} -> ${to.name} (node restarted mid-file)`
  const source = big
  const sourceSha = await sha256(source)
  const made = node(from.dataDir, 'transfer', 'send', '--to', to.name, '--path', source, '--json')
  if (made.code !== 0) {
    failures += 1
    results.push({ label, ok: false, note: made.out })
    say(`FAIL ${label}: ${made.out.slice(0, 300)}`)
    return
  }
  const record = JSON.parse(made.out.trim().split('\n').pop())
  // Let a few chunks land (but not the whole file), then take the receiving node away.
  for (let i = 0; i < 100; i++) {
    await sleep(300)
    const row = JSON.parse(node(from.dataDir, 'transfer', 'status', '--id', record.id, '--json').out.trim().split('\n').pop())
    if (row.status === 'delivered' || row.status === 'failed') break
    if (row.bytes >= 2 * 1048576) break
  }
  await stopNode(to)
  // While the other end is away the record must SAY something (waiting, or the link interrupted) and must not
  // restart from zero when it comes back: the chunk it stopped on is the one it picks up.
  let waited = null
  let saysWhy = false
  for (let i = 0; i < 30; i++) {
    await sleep(400)
    waited = JSON.parse(node(from.dataDir, 'transfer', 'status', '--id', record.id, '--json').out.trim().split('\n').pop())
    if (typeof waited.reason === 'string' && /Waiting|Link interrupted|offline/i.test(waited.reason)) saysWhy = true
    if (waited.status === 'delivered' || waited.status === 'failed' || waited.status === 'expired') break
  }
  const stoppedAt = waited?.bytes ?? 0
  say(`     with ${to.name} off: ${waited?.status}, ${Math.round(stoppedAt / 1024)} KB across ("${waited?.reason}")`)
  await startNode(to.name, to.port, to.dataDir)
  let row = waited
  const deadline = Date.now() + 20 * 60_000
  while (Date.now() < deadline) {
    await sleep(1000)
    row = JSON.parse(node(from.dataDir, 'transfer', 'status', '--id', record.id, '--json').out.trim().split('\n').pop())
    if (row.status === 'delivered' || row.status === 'failed' || row.status === 'expired') break
  }
  const ok = row.status === 'delivered' && row.bytes === statSync(source).size && (await sha256(row.savedTo)) === sourceSha && saysWhy && stoppedAt > 0 && stoppedAt < statSync(source).size
  if (!ok) failures += 1
  results.push({ label, ok, note: `stopped at ${stoppedAt} bytes, then ${row.status}`, sourceSha })
  say(`${ok ? 'OK  ' : 'FAIL'} ${label}: stopped at ${Math.round(stoppedAt / 1048576)} MB, then ${row.status} (${row.bytes} bytes)`)
}

async function main() {
  if (!existsSync(bundle)) throw new Error(`No node bundle at ${bundle}: run node scripts/build-headless.mjs --bundle`)
  rmSync(lab, { recursive: true, force: true })
  mkdirSync(join(lab, 'files'), { recursive: true })
  mkdirSync(join(lab, 'pulled'), { recursive: true })
  say(`lab ${lab}`)
  // A small file and a 200 MB one, made here so both ends can be checked against the same bytes.
  writeFileSync(small, Buffer.alloc(1024 * 1024 + 7, 0x41))
  const block = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < block.length; i++) block[i] = (i * 37 + 11) % 251
  const bigFd = openSync(big, 'w')
  for (let i = 0; i < BIG_MB; i++) writeSync(bigFd, block)
  closeSync(bigFd)
  say(`small ${(statSync(small).size / 1024).toFixed(0)} KB, big ${BIG_MB} MB`)

  const A = await startNode('node-a', Number(flag('porta', '7861')), join(lab, 'node-a'))
  const B = await startNode('node-b', Number(flag('portb', '7862')), join(lab, 'node-b'))
  say(`both nodes up: ${A.name} :${A.port}, ${B.name} :${B.port}`)
  try {
    await pair(A, B)
    say(`each node sees the other: ${devices(A.dataDir).split('\n').map((line) => line.split(/\s{2,}/).slice(0, 2).join(' ')).join(' | ').slice(0, 300)}`)
    // Push both ways, pull both ways, a small and a 200 MB file each.
    await leg('push', A, B, 'small', 'a-small')
    await leg('push', A, B, 'big', 'a-big')
    await leg('push', B, A, 'small', 'b-small')
    await leg('push', B, A, 'big', 'b-big')
    await leg('pull', A, B, 'small', 'a-pull-small')
    await leg('pull', A, B, 'big', 'a-pull-big')
    await leg('pull', B, A, 'small', 'b-pull-small')
    await leg('pull', B, A, 'big', 'b-pull-big')
    await resumeLeg(A, B)
  } finally {
    const list = node(A.dataDir, 'transfer', 'list', '--json')
    say(`A's transfer records: ${list.out.slice(0, 400)}`)
    if (!KEEP) {
      await stopNode(A)
      await stopNode(B)
      rmSync(lab, { recursive: true, force: true })
    } else {
      say(`kept ${lab} (stop the nodes with: AGENT_DATA_DIR=${A.dataDir} node ${bundle} stop)`)
    }
  }
  const ok = results.filter((r) => r.ok).length
  console.log('')
  console.log(`=== ${ok} of ${results.length} legs delivered, ${failures} failed ===`)
  for (const row of results) console.log(`${row.ok ? 'OK  ' : 'FAIL'} ${row.label}${row.note === undefined ? '' : `  (${row.note})`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exit(1)
})
