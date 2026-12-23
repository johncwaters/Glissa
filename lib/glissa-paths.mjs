import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))

export function resolveRepositoryPath(...pathSegments) {
  return resolve(repositoryRoot, ...pathSegments)
}

function isLegacyCheckoutHoldingLiveData() {
  return existsSync(resolveRepositoryPath('memory'))
}

export function resolveGlissaDataDirectory(environment = process.env) {
  if (environment.GLISSA_DATA_DIR) return resolve(environment.GLISSA_DATA_DIR)
  if (isLegacyCheckoutHoldingLiveData()) return resolveRepositoryPath()
  return resolveInstalledDataDirectory(environment)
}

export function resolveInstalledDataDirectory(environment = process.env) {
  if (environment.GLISSA_DATA_DIR) return resolve(environment.GLISSA_DATA_DIR)
  return join(environment.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'glissa')
}

export async function canonicalDirectory(directoryPath) {
  const absolutePath = resolve(directoryPath)
  try {
    return await realpath(absolutePath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return join(await canonicalDirectory(dirname(absolutePath)), basename(absolutePath))
  }
}

export function resolveDataPath(environment, ...pathSegments) {
  return resolve(resolveGlissaDataDirectory(environment), ...pathSegments)
}

export function resolveGlissaStateDirectory(environment = process.env) {
  if (environment.GLISSA_STATE_DIR) return environment.GLISSA_STATE_DIR
  return join(environment.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'glissa')
}

export function getMoneyLedgerFilePath(environment = process.env) {
  return join(resolveGlissaStateDirectory(environment), 'money', 'ledger.json')
}

export function resolveGlissaConfigDirectory(environment = process.env) {
  if (environment.GLISSA_CONFIG_DIR) return environment.GLISSA_CONFIG_DIR
  return join(environment.XDG_CONFIG_HOME || join(homedir(), '.config'), 'glissa')
}

export function resolveGlissaConfigFilePath(environment = process.env) {
  return join(resolveGlissaConfigDirectory(environment), 'config.json')
}

export function expandHomePath(filePath) {
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2))
  return filePath
}

export function findMoneyDirectoryOutsideSandboxDenials(settingsText, environment = process.env) {
  const deniedDirectories = (JSON.parse(settingsText).sandbox?.filesystem?.denyRead ?? []).map((deniedPath) => resolve(expandHomePath(deniedPath)))
  const moneyDirectory = resolve(dirname(getMoneyLedgerFilePath(environment)))
  if (deniedDirectories.includes(moneyDirectory)) return null
  return moneyDirectory
}
