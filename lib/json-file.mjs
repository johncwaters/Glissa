import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const lockRetryIntervalMs = 50
const lockTimeoutMs = 5_000
const staleLockAgeMs = 30_000
const temporaryFileNamePattern = /\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/

function tryCreateLockFile(lockFilePath) {
  try {
    closeSync(openSync(lockFilePath, 'wx'))
    return true
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    return false
  }
}

function removeLockFile(lockFilePath) {
  try {
    unlinkSync(lockFilePath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function isLockFileStale(lockFilePath) {
  const lockFileStats = statSync(lockFilePath, { throwIfNoEntry: false })
  return lockFileStats !== undefined && Date.now() - lockFileStats.mtimeMs >= staleLockAgeMs
}

function removeLockFileOfDeadProcess(lockFilePath) {
  if (!isLockFileStale(lockFilePath)) return
  const removalLockFilePath = `${lockFilePath}.removing`
  if (!tryCreateLockFile(removalLockFilePath)) {
    removeLockFileOfDeadProcess(removalLockFilePath)
    return
  }
  try {
    if (isLockFileStale(lockFilePath)) removeLockFile(lockFilePath)
  } finally {
    removeLockFile(removalLockFilePath)
  }
}

async function acquireFileLock(lockFilePath, lockedFilePath) {
  const giveUpAt = Date.now() + lockTimeoutMs
  while (!tryCreateLockFile(lockFilePath)) {
    removeLockFileOfDeadProcess(lockFilePath)
    if (Date.now() >= giveUpAt) throw new Error(`File is locked by another process: ${lockedFilePath}`)
    await delay(lockRetryIntervalMs)
  }
}

export async function withJsonFileLock(jsonFilePath, runInsideLock) {
  const lockFilePath = `${jsonFilePath}.lock`
  await acquireFileLock(lockFilePath, jsonFilePath)
  try {
    return await runInsideLock()
  } finally {
    removeLockFile(lockFilePath)
  }
}

export async function readJsonFile(jsonFilePath) {
  return JSON.parse(await readFile(jsonFilePath, 'utf8'))
}

export function readJsonFileSync(jsonFilePath) {
  return JSON.parse(readFileSync(jsonFilePath, 'utf8'))
}

export async function writePrivateFileAtomically(filePath, contents) {
  const temporaryFilePath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryFilePath, contents, { mode: 0o600, flag: 'wx' })
    await rename(temporaryFilePath, filePath)
  } catch (error) {
    await unlink(temporaryFilePath).catch((unlinkError) => {
      if (unlinkError?.code !== 'ENOENT') throw unlinkError
    })
    throw error
  }
}

export async function removeInterruptedWrites(directoryPath) {
  const fileNames = await readdir(directoryPath).catch((error) => {
    if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error
    return []
  })
  await Promise.all(fileNames.filter((fileName) => temporaryFileNamePattern.test(fileName)).map((fileName) => unlink(join(directoryPath, fileName))))
}

export async function writeJsonFileAtomically(jsonFilePath, contents) {
  await writePrivateFileAtomically(jsonFilePath, `${JSON.stringify(contents, null, 2)}\n`)
}
