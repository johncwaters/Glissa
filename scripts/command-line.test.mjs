import './fixture-test-helpers.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const scriptsDirectory = fileURLToPath(new URL('.', import.meta.url))

test('a script run through the data directory scripts symlink still runs its command', (context) => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glissa-symlink-'))
  context.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }))
  fs.symlinkSync(scriptsDirectory, path.join(dataDirectory, 'scripts'))

  const travelRun = spawnSync(process.execPath, ['scripts/travel.mjs'], { cwd: dataDirectory, encoding: 'utf8' })

  assert.equal(travelRun.status, 2)
  assert.match(travelRun.stderr, /Unknown command/)
})
