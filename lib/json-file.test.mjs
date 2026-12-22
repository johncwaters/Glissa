import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { writeJsonFileAtomically, writePrivateFileAtomically } from './json-file.mjs'

const contendingThreadCount = 8
const lockedFileCount = 150
const raceIntervalMs = 8
const contenderSource = `
const { workerData, parentPort } = require('node:worker_threads')
const { setTimeout: delay } = require('node:timers/promises')
import(workerData.moduleUrl).then(async ({ withJsonFileLock }) => {
  const holderCounts = new Int32Array(workerData.holderCounts)
  parentPort.postMessage('ready')
  const [firstRaceAt] = await require('node:events').once(parentPort, 'message')
  const holds = []
  for (const [fileIndex, lockedFilePath] of workerData.lockedFilePaths.entries()) {
    const raceAt = firstRaceAt + fileIndex * workerData.raceIntervalMs
    await delay(Math.max(0, raceAt - Date.now() - 2))
    while (Date.now() < raceAt);
    holds.push(withJsonFileLock(lockedFilePath, async () => {
      const isAlreadyHeld = Atomics.add(holderCounts, fileIndex, 1) > 0
      await delay(2)
      Atomics.sub(holderCounts, fileIndex, 1)
      return isAlreadyHeld
    }))
  }
  parentPort.postMessage((await Promise.all(holds)).filter(Boolean).length)
  parentPort.close()
})`

function createScratchDirectory() {
  return mkdtemp(join(tmpdir(), 'glissa-json-file-'))
}

function readNextMessage(worker) {
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
  })
}

test('processes that find a dead process\'s lock at the same moment never hold it together', async () => {
  const scratchDirectory = await createScratchDirectory()
  const lockedFilePaths = Array.from({ length: lockedFileCount }, (_, fileIndex) => join(scratchDirectory, `ledger-${fileIndex}.json`))
  const longAgo = new Date(Date.now() - 60_000)
  const lockFilePaths = lockedFilePaths.map((lockedFilePath) => `${lockedFilePath}.lock`)
  const interruptedRemovalPaths = lockFilePaths.filter((_, fileIndex) => fileIndex % 2 === 1).map((lockFilePath) => `${lockFilePath}.removing`)
  for (const deadProcessFilePath of [...lockFilePaths, ...interruptedRemovalPaths]) {
    await writeFile(deadProcessFilePath, '')
    await utimes(deadProcessFilePath, longAgo, longAgo)
  }
  const holderCounts = new SharedArrayBuffer(4 * lockedFileCount)
  const moduleUrl = new URL('./json-file.mjs', import.meta.url).href
  const contenders = Array.from({ length: contendingThreadCount }, () => new Worker(contenderSource, { eval: true, workerData: { holderCounts, lockedFilePaths, moduleUrl, raceIntervalMs } }))
  await Promise.all(contenders.map(readNextMessage))
  const sharedHoldCounts = Promise.all(contenders.map(readNextMessage))
  const firstRaceAt = Date.now() + 50
  for (const contender of contenders) contender.postMessage(firstRaceAt)
  assert.deepEqual(await sharedHoldCounts, contenders.map(() => 0))
  assert.deepEqual(await readdir(scratchDirectory), [])
})

test('an atomic write replaces a file whole, keeps it private, and leaves nothing behind when it fails', async () => {
  const scratchDirectory = await createScratchDirectory()
  const filePath = join(scratchDirectory, 'ledger.json')
  await writeFile(filePath, 'earlier', { mode: 0o644 })
  await writeJsonFileAtomically(filePath, { tasks: [] })
  assert.equal(await readFile(filePath, 'utf8'), '{\n  "tasks": []\n}\n')
  assert.equal((await stat(filePath)).mode & 0o777, 0o600)
  await assert.rejects(writePrivateFileAtomically(scratchDirectory, 'text'))
  assert.deepEqual((await readdir(join(scratchDirectory, '..'))).filter((name) => name.startsWith(`${scratchDirectory.split('/').at(-1)}.`)), [])
})
