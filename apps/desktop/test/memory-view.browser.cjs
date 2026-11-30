// Run against the web preview: MEMORY_VIEW_URL=http://localhost:5173 node apps/desktop/test/memory-view.browser.cjs
// Set CHROME_PATH to a local Chrome or Edge executable. All data stays in the mock bridge.
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true })
  try {
    for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme })
      await page.goto(`${process.env.MEMORY_VIEW_URL || 'http://localhost:5173'}/?demo=1#/memory`)
      await page.waitForFunction(() => window.__previewAgent)
      await page.evaluate(async () => {
        const agent = window.__previewAgent
        const current = await agent.data.upsert('memory', { title: 'Current access', body: 'Current test page', kind: 'person', topics: 'test' })
        await agent.data.upsert('memory', { title: 'Old access', body: 'Old test page', kind: 'person', topics: 'test', volatility: 'volatile', volatileKind: 'access', verifiedAt: '2020-11-14T00:00:00Z', source: 'test source' })
        await agent.data.upsert('memory', { title: 'Previous access', body: 'Superseded test page', kind: 'fact', topics: 'test', supersededBy: current.id, supersededAt: '2020-11-20T00:00:00Z' })
      })
      await page.getByRole('button', { name: /Needs checking/ }).click()
      const stale = page.locator('div').filter({ has: page.getByText('Old access', { exact: true }) }).filter({ has: page.getByRole('button', { name: 'Still true' }) }).last()
      await stale.waitFor()
      assert.match(await stale.innerText(), /Person.*window 3 days.*test source/s)
      assert.equal(await stale.getByRole('button', { name: 'Recheck' }).count(), 0)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await stale.getByRole('button', { name: 'Open', exact: true }).click()
      await page.getByRole('heading', { name: 'Old access', exact: true }).waitFor()
      await stale.getByRole('button', { name: 'Edit', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
      await stale.getByRole('button', { name: 'Still true' }).click()
      await page.waitForFunction(async () => (await window.__previewAgent.memory.freshnessList()).stale.length === 0)
      assert.equal(await page.evaluate(async () => (await window.__previewAgent.data.list('memory')).find((row) => row.title === 'Old access').source), 'user')
      const superseded = page.locator('div').filter({ has: page.getByText('Previous access', { exact: true }) }).filter({ has: page.getByRole('button', { name: 'Restore', exact: true }) }).last()
      assert.match(await superseded.innerText(), /Current access/)
      await superseded.getByRole('button', { name: 'Restore', exact: true }).click()
      await page.waitForFunction(async () => (await window.__previewAgent.memory.freshnessList()).superseded.length === 0)
      await page.getByText('Nothing needs checking.').waitFor()
      await page.evaluate(async () => window.__previewAgent.data.upsert('memory', { title: 'Close old page', body: 'test', kind: 'fact', topics: '', volatility: 'volatile', verifiedAt: '2020-01-01T00:00:00Z' }))
      const closing = page.locator('div').filter({ has: page.getByText('Close old page', { exact: true }) }).filter({ has: page.getByRole('button', { name: 'Close', exact: true }) }).last()
      await closing.getByRole('button', { name: 'Close', exact: true }).click()
      await page.waitForFunction(async () => (await window.__previewAgent.data.list('memory')).find((row) => row.title === 'Close old page').status === 'closed')
      await page.close()
    }
    console.log('Memory review: four layouts and actions passed')
  } finally { await browser.close() }
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
