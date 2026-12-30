import { checkBrowserUrl } from '../src/main/browser/url-policy'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { FileKeyCipher } from '../src/headless/file-cipher'
import { Secrets } from '../src/main/secrets'
import { BrowserVault } from '../src/main/vault/browser-vault'
import { VaultStore } from '../src/main/vault/store'
import { browserOwner } from '../src/main/browser/owner'
import { findChromium, HeadlessBrowser } from '../src/headless/browser'

// A real Chromium, driven the way the server drives it. Skipped on a machine without one.
const chromium = findChromium()
const PAGE = `<!doctype html><html><head><title>Test page</title></head><body>
<h1>Hello there</h1>
<label>Search here <input id="q" aria-label="Search here"></label>
<button id="go" onclick="document.getElementById('out').textContent = 'pressed ' + document.getElementById('q').value">Press me</button>
<p id="out">waiting</p>
<a href="/two">Second page</a>
</body></html>`

let server: Server
let base = ''
let dir = ''
let browser: HeadlessBrowser

beforeAll(async () => {
  server = createServer((req, res) => {
    const scripts: Record<string, string> = {
      '/shared-worker.js': 'onconnect = event => event.ports[0].postMessage("shared worker")',
      '/service-worker.js': 'onmessage = event => event.ports[0].postMessage("service worker")',
      '/audio-worklet.js': `registerProcessor('test-processor', class extends AudioWorkletProcessor {
        process(_inputs, outputs) { outputs[0][0].fill(0.5); return true }
      })`,
    }
    const script = scripts[req.url ?? '']
    if (script !== undefined) {
      res.setHeader('content-type', 'text/javascript')
      res.end(script)
      return
    }
    if (req.url === '/worker-frame') {
      res.setHeader('content-type', 'text/html')
      res.end(`<!doctype html><iframe srcdoc="<script>
        const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(&quot;frame worker&quot;)'],
          {type: 'text/javascript'})));
        worker.onmessage = event => top.postMessage(event.data, '*');
      </script>"></iframe>`)
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end(req.url === '/two' ? '<!doctype html><title>Two</title><h1>Page two</h1>' : PAGE)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  base = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`
  dir = mkdtempSync(join(tmpdir(), 'agent-node-browser-'))
  if (chromium !== null) browser = new HeadlessBrowser({ dir: join(dir, 'browser'), executable: chromium, idleMs: 60_000, navigationPolicy: url => checkBrowserUrl(url, { personTyped: true }) })
})

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const as = <T>(owner: string, work: () => Promise<T>): Promise<T> => browserOwner.run({ owner }, work)

describe.skipIf(chromium === null)('headless browser (real Chromium)', () => {
  it('blocks a private redirect before the redirected server sees it', async () => {
    let requests = 0
    const site = createServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: `http://127.0.0.1:${(site.address() as { port: number }).port}/private` }).end()
      } else {
        if (request.url === '/private') requests += 1
        response.end('Private document')
      }
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const port = (site.address() as { port: number }).port
    const start = `http://127.0.0.1:${port}/redirect`
    const guarded = new HeadlessBrowser({
      dir: join(dir, 'guarded'), executable: chromium!,
      navigationPolicy: url => checkBrowserUrl(url, { personTyped: url === start }),
    })
    try {
      expect(await guarded.open(start)).toMatch(/blocked|aborted/i)
      expect(requests).toBe(0)
    } finally {
      await guarded.close()
      await new Promise<void>(resolve => site.close(() => resolve()))
    }
  }, 30_000)

  it('guards private document requests in new windows and embedded frames', async () => {
    const requests: string[] = []
    const site = createServer((request, response) => {
      requests.push(request.url ?? '')
      response.setHeader('content-type', 'text/html')
      response.end(request.url === '/start'
        ? `<title>Start</title><iframe src="/embedded"></iframe><button onclick="window.open('/popup')">Open</button>`
        : '<title>Private</title>')
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const port = (site.address() as { port: number }).port
    const start = `http://127.0.0.1:${port}/start`
    const guarded = new HeadlessBrowser({
      dir: join(dir, 'guarded-windows'), executable: chromium!,
      navigationPolicy: url => checkBrowserUrl(url, { personTyped: url === start }),
    })
    try {
      expect(await guarded.open(start)).toContain('Title: Start')
      expect(await guarded.act({ action: 'click', name: 'Open' })).toMatch(/^Done: click/)
      expect(requests).toContain('/start')
      expect(requests).not.toContain('/embedded')
      expect(requests).not.toContain('/popup')
    } finally {
      await guarded.close()
      await new Promise<void>(resolve => site.close(() => resolve()))
    }
  }, 30_000)

  it('opens a page, reads its outline, types and clicks with trusted input, and runs a script', async () => {
    const outline = await as('main', () => browser.open(`${base}/`))
    expect(outline).toContain('Title: Test page')
    expect(outline).toMatch(/\[\d+\] \w+ "Press me"/)

    const typed = await as('main', () => browser.act({ action: 'type', name: 'Search here', text: 'hello world' }))
    expect(typed).toMatch(/^Done: type/)
    await as('main', () => browser.act({ action: 'click', name: 'Press me' }))
    const result = await as('main', () => browser.evaluate("({ out: document.getElementById('out').textContent, trusted: true })", 10))
    expect(result).toContain('pressed hello world')

    const snap = await as('main', () => browser.snapshotPro({}))
    expect(snap).toContain('Press me')
    const shot = await as('main', () => browser.screenshot())
    expect(shot !== null && existsSync(shot)).toBe(true)
  }, 90_000)

  it('gives each agent its own tab', async () => {
    await as('helper-a', () => browser.open(`${base}/two`))
    await as('helper-b', () => browser.open(`${base}/`))
    expect(await as('helper-a', () => browser.snapshot())).toContain('Title: Two')
    expect(await as('helper-b', () => browser.snapshot())).toContain('Title: Test page')
    expect(await as('nobody-yet', () => browser.snapshot())).toMatch(/No page is open yet/)
  }, 90_000)

  it('starts workers and worklets in two agents’ tabs and in nested frames', async () => {
    const owners = ['worker-a', 'worker-b']
    await Promise.all(owners.map(owner => as(owner, () => browser.open(base))))
    const startWorkers = (owner: string): Promise<unknown> => as(owner, () => browser.evaluateRaw(`
      Promise.all([
        new Promise(resolve => {
          const nested = 'postMessage("nested worker")';
          const source = 'const child = new Worker(URL.createObjectURL(new Blob([' + JSON.stringify(nested)
            + '], {type: "text/javascript"}))); child.onmessage = event => postMessage(event.data)';
          const worker = new Worker(URL.createObjectURL(new Blob([source], {type: 'text/javascript'})));
          worker.onmessage = event => resolve(event.data);
        }),
        new Promise(resolve => {
          const shared = new SharedWorker('/shared-worker.js');
          shared.port.onmessage = event => resolve(event.data);
        }),
        navigator.serviceWorker.register('/service-worker.js').then(async () => {
          const registration = await navigator.serviceWorker.ready;
          return new Promise(resolve => {
            const channel = new MessageChannel();
            channel.port1.onmessage = event => resolve(event.data);
            registration.active.postMessage('', [channel.port2]);
          });
        }),
        (async () => {
          const context = new OfflineAudioContext(1, 128, 44100);
          await context.audioWorklet.addModule('/audio-worklet.js');
          const node = new AudioWorkletNode(context, 'test-processor');
          node.connect(context.destination);
          const rendered = await context.startRendering();
          return rendered.getChannelData(0)[0];
        })(),
        new Promise(resolve => {
          window.addEventListener('message', event => resolve(event.data), {once: true});
          const frame = document.createElement('iframe');
          frame.src = location.origin.replace('127.0.0.1', 'localhost') + '/worker-frame';
          document.body.append(frame);
        }),
      ])
    `, 7000))
    const results = await Promise.all(owners.map(startWorkers))
    for (const result of results) {
      expect(result).toEqual(['nested worker', 'shared worker', 'service worker', 0.5, 'frame worker'])
    }
  }, 30_000)

  it('closes Chromium when told to and starts again on the next call', async () => {
    await browser.close('test')
    expect(browser.isRunning()).toBe(false)
    const again = await as('main', () => browser.open(`${base}/two`))
    expect(again).toContain('Page two')
    expect(browser.isRunning()).toBe(true)
  }, 90_000)

  it('keeps browser tabs and cookies isolated across interleaved profile calls', async () => {
    const work = <T>(run: () => T): T => browser.withPartition('work', run)
    const personal = <T>(run: () => T): T => browser.withPartition('personal', run)
    await Promise.all([work(() => browser.open(base)), personal(() => browser.open(`${base}/two`))])
    await work(() => browser.evaluateRaw("document.cookie = 'profile=work'"))
    expect(await personal(() => browser.evaluateRaw('document.cookie'))).toBe('')
    expect(await work(() => browser.evaluateRaw('document.cookie'))).toBe('profile=work')
    expect(await personal(() => browser.snapshot())).toContain('Page two')
    expect(await work(() => browser.snapshot())).toContain('Hello there')
  }, 90_000)

  it('replaces a crashed renderer on the next open', async () => {
    const run = <T>(work: () => T): T => browser.withPartition('crash-test', work)
    expect(await run(() => browser.open(`${base}/two`))).toContain('Page two')
    const [port] = readFileSync(join(dir, 'browser', 'crash-test', 'DevToolsActivePort'), 'utf8').split('\n')
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ url: string; webSocketDebuggerUrl: string }>
    const target = tabs.find((tab) => tab.url === `${base}/two`)
    expect(target).toBeDefined()
    const socket = new WebSocket(target!.webSocketDebuggerUrl)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true })
        socket.addEventListener('error', () => reject(new Error('Could not attach to test tab')), { once: true })
      })
      socket.send(JSON.stringify({ id: 1, method: 'Page.crash' }))
      await expect.poll(() => run(() => browser.hasPage()), { timeout: 5000 }).toBe(false)
      expect(await run(() => browser.open(base))).toContain('Hello there')
    } finally {
      socket.close()
    }
  }, 90_000)

  it('relaunches a profile after Chromium exits outside the driver', async () => {
    const run = <T>(work: () => T): T => browser.withPartition('exit-test', work)
    expect(await run(() => browser.open(base))).toContain('Hello there')
    const [port, path] = readFileSync(join(dir, 'browser', 'exit-test', 'DevToolsActivePort'), 'utf8').trim().split('\n')
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true })
        socket.addEventListener('error', () => reject(new Error('Could not attach to test browser')), { once: true })
      })
      socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
      await expect.poll(() => run(() => browser.isRunning()), { timeout: 5000 }).toBe(false)
      expect(await run(() => browser.open(`${base}/two`))).toContain('Page two')
    } finally {
      socket.close()
    }
  }, 90_000)

  it('rejects a passkey request without a Vault credential and keeps the page usable', async () => {
    browser.setVault(new BrowserVault(new VaultStore(new Secrets(join(dir, 'secrets'), new FileKeyCipher(join(dir, 'secrets.key'))))))
    const run = <T>(work: () => T): T => browser.withPartition('passkey-test', work)
    expect(await run(() => browser.open(base))).toContain('Hello there')
    const result = await run(() => browser.evaluateRaw(`navigator.credentials.get({
      publicKey: { challenge: new Uint8Array(32), rpId: location.hostname }
    }).then(() => 'accepted', (error) => error.name)`, 3000))
    expect(result).toBe('NotAllowedError')
    expect(await run(() => browser.snapshot())).toContain('Hello there')
  }, 90_000)
})
