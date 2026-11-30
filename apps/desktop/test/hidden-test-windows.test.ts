import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('creates Electron test windows hidden', () => {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? files(path) : /\.(?:ts|cjs|js)$/.test(entry.name) ? [path] : []
  })
  const constructor = new RegExp('new Browser' + 'Window\\s*\\(\\s*\\{([^}]+)', 'g')
  const violations: string[] = []
  for (const file of files(root)) {
    for (const match of readFileSync(file, 'utf8').matchAll(constructor)) {
      if (!/\bshow\s*:\s*false\b/.test(match[1] ?? '')) violations.push(file)
    }
  }
  expect(violations).toEqual([])
})
