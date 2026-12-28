import { execFile } from 'node:child_process'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  findMoneyDirectoryOutsideSandboxDenials,
  resolveDataPath,
  resolveGlissaConfigDirectory,
  resolveGlissaConfigFilePath,
  resolveGlissaDataDirectory,
  resolveRepositoryPath,
} from '../lib/glissa-paths.mjs'
import { readJsonFile, writePrivateFileAtomically } from '../lib/json-file.mjs'
import { isHoldActive } from '../lib/serve-hold.mjs'
import { dreamCommandName, promptsByMode } from './dispatch-modes.mjs'
import { readGlissaConfig } from './glissa-config.mjs'
import { logEvent } from './log.mjs'
import { getProfileDirectory } from './profile.mjs'
import { readPersonaText, readServeState, renderMcpServers, renderSystemPrompt, resolveGlissaDirectories, resolveServeStateFilePath } from './serve.mjs'
import { getTaskFilePath } from './tasks.mjs'

const executeFile = promisify(execFile)
const separateRunTimeoutMs = 240_000
const separateRunMaximumOutputBytes = 16 * 1024 * 1024
const refusalOnlyTheOperatorOrAResetCanFixPattern = /usage limit|rate limit|authenticat|log ?in|credit balance|billing|account (is )?on hold/i
const dreamAllowedPermissions = [
  'Bash(node scripts/tasks.mjs *)',
  'Bash(node scripts/profile.mjs archive --stdin*)',
]
const dreamExtraDeniedTools = ['WebFetch', 'WebSearch', 'Agent']

export const separateRunsByMode = {
  watch: {
    model: 'sonnet',
    fallbackModel: null,
    strictMcpConfig: true,
    selectMcpServers: (serverName) => serverName.startsWith('gog_'),
  },
  [dreamCommandName]: {
    model: 'opus',
    fallbackModel: 'sonnet',
    strictMcpConfig: false,
    selectMcpServers: (serverName) => serverName.startsWith('gog_') || serverName === 'buffer',
  },
}

async function isSessionHeld(environment, now) {
  const { stateDirectory } = resolveGlissaDirectories(environment)
  const { hold } = await readServeState(resolveServeStateFilePath(stateDirectory))
  return isHoldActive(hold, now.getTime())
}

function appendUniqueItems(targetList, items) {
  for (const item of items) {
    if (!targetList.includes(item)) targetList.push(item)
  }
}

function applyMoneyDirectoryDenials(settings, environment) {
  const unhiddenMoneyDirectory = findMoneyDirectoryOutsideSandboxDenials(JSON.stringify(settings), environment)
  if (!unhiddenMoneyDirectory) return
  settings.sandbox ??= {}
  settings.sandbox.filesystem ??= {}
  settings.sandbox.filesystem.denyRead ??= []
  settings.permissions ??= {}
  settings.permissions.deny ??= []
  appendUniqueItems(settings.sandbox.filesystem.denyRead, [unhiddenMoneyDirectory])
  appendUniqueItems(settings.permissions.deny, [`Read(${unhiddenMoneyDirectory}/**)`])
}

function hardenDreamSettings(settings, dataDirectory) {
  const chatDirectory = join(dataDirectory, 'context', 'chat')
  settings.permissions ??= {}
  settings.permissions.allow = [...dreamAllowedPermissions]
  settings.permissions.deny ??= []
  appendUniqueItems(settings.permissions.deny, [...dreamExtraDeniedTools, `Read(${chatDirectory}/**)`, 'Read(context/chat/**)'])
  settings.sandbox ??= {}
  settings.sandbox.excludedCommands = []
  settings.sandbox.network ??= {}
  settings.sandbox.network.allowedDomains = []
}

async function writeSeparateLaunchFiles({ mode, selectMcpServers, environment }) {
  const packageRoot = resolveRepositoryPath()
  const configDirectory = resolveGlissaConfigDirectory(environment)
  const dataDirectory = resolveGlissaDataDirectory(environment)
  const config = readGlissaConfig(resolveGlissaConfigFilePath(environment))
  const launchDirectory = join(dataDirectory, 'launch')
  await mkdir(launchDirectory, { recursive: true })
  const settings = await readJsonFile(join(packageRoot, 'systemd', 'glissa-settings.json'))
  delete settings.enabledPlugins
  applyMoneyDirectoryDenials(settings, environment)
  if (mode === dreamCommandName) hardenDreamSettings(settings, dataDirectory)
  const selectedServers = Object.fromEntries(
    Object.entries(renderMcpServers(config, packageRoot)).filter(([serverName]) => selectMcpServers(serverName)),
  )
  const launchFilePaths = {
    settingsPath: join(launchDirectory, `${mode}-settings.json`),
    mcpConfigPath: join(launchDirectory, `${mode}-mcp.json`),
    systemPromptPath: join(launchDirectory, `${mode}-system-prompt.md`),
  }
  const runtimeText = await readFile(join(packageRoot, 'prompts', 'runtime.md'), 'utf8')
  const personaText = await readPersonaText(configDirectory, packageRoot)
  await writePrivateFileAtomically(launchFilePaths.settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  await writePrivateFileAtomically(launchFilePaths.mcpConfigPath, `${JSON.stringify({ mcpServers: selectedServers }, null, 2)}\n`)
  await writePrivateFileAtomically(launchFilePaths.systemPromptPath, renderSystemPrompt({ config, runtimeText, personaText }))
  return { packageRoot, ...launchFilePaths }
}

function buildSeparateClaudeArguments({ mode, model, fallbackModel, strictMcpConfig, packageRoot, settingsPath, mcpConfigPath, systemPromptPath }) {
  return [
    '-p', promptsByMode[mode],
    '--model', model,
    ...(fallbackModel ? ['--fallback-model', fallbackModel] : []),
    '--output-format', 'json',
    '--setting-sources', '',
    '--settings', settingsPath,
    '--plugin-dir', packageRoot,
    ...(strictMcpConfig ? ['--strict-mcp-config'] : []),
    '--mcp-config', mcpConfigPath,
    '--append-system-prompt-file', systemPromptPath,
  ]
}

function buildSeparateRunEnvironment(mode, environment) {
  const childEnvironment = { ...environment, GLISSA_RUNTIME_SESSION: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  delete childEnvironment.GLISSA_DREAM_SESSION
  delete childEnvironment.GLISSA_RUNTIME_DIR
  delete childEnvironment.XDG_RUNTIME_DIR
  if (mode === dreamCommandName) childEnvironment.GLISSA_DREAM_SESSION = '1'
  return childEnvironment
}

function readRunOutcome(stdout) {
  try {
    return JSON.parse(stdout)
  } catch {
    return null
  }
}

async function readModifiedTimeNs(filePath) {
  try {
    return (await stat(filePath, { bigint: true })).mtimeNs
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function readDreamMutationSnapshot(environment) {
  const profileDirectory = resolve(getProfileDirectory(environment))
  const memoryDirectory = dirname(profileDirectory)
  const watchedPaths = [
    getTaskFilePath(environment),
    profileDirectory,
    join(memoryDirectory, 'archive'),
    join(memoryDirectory, 'context'),
    join(memoryDirectory, 'archive', 'context'),
  ]
  const watchedMtimes = await Promise.all(watchedPaths.map(readModifiedTimeNs))
  const reportMtime = await readModifiedTimeNs(resolveDataPath(environment, 'context', 'dream.md'))
  return { watchedMtimes, reportMtime }
}

async function checkDreamMutatedWithoutReport(mode, environment, beforeSnapshot) {
  if (mode !== dreamCommandName || !beforeSnapshot) return false
  const afterSnapshot = await readDreamMutationSnapshot(environment).catch(() => null)
  if (!afterSnapshot) return false
  const hasMutation = beforeSnapshot.watchedMtimes.some((beforeMtime, pathIndex) => beforeMtime !== afterSnapshot.watchedMtimes[pathIndex])
  return hasMutation && beforeSnapshot.reportMtime === afterSnapshot.reportMtime
}

function buildRunFields(mode, runOutcome, startedAtMs) {
  return {
    mode,
    duration_ms: Date.now() - startedAtMs,
    turns: runOutcome?.num_turns ?? null,
    cost_usd: runOutcome?.total_cost_usd ?? null,
  }
}

function summarizeRunFailureReason(runOutcome, failureReason) {
  const rawReason = runOutcome?.result ?? failureReason ?? runOutcome?.subtype ?? 'run error'
  return String(rawReason).slice(0, 200)
}

function logSeparateRunOutcome({ mode, runOutcome, startedAtMs, failureReason, mutatedWithoutReport }) {
  const runFields = buildRunFields(mode, runOutcome, startedAtMs)
  if (runOutcome?.is_error === false && failureReason === null) {
    logEvent('dispatch', `${mode}_ran`, runFields)
    return 0
  }
  const reason = summarizeRunFailureReason(runOutcome, failureReason)
  if (mutatedWithoutReport) {
    logEvent('dispatch', 'failed', { ...runFields, reason: `partial dream refused before report: ${reason}`.slice(0, 200) })
    return 3
  }
  if (refusalOnlyTheOperatorOrAResetCanFixPattern.test(reason)) {
    logEvent('dispatch', `${mode}_refused`, { ...runFields, reason })
    return 0
  }
  logEvent('dispatch', 'failed', { ...runFields, reason })
  return 3
}

export async function runSeparateClaudeRun({ mode, model, fallbackModel, strictMcpConfig, selectMcpServers, environment, now }) {
  if (await isSessionHeld(environment, now)) {
    logEvent('dispatch', 'skipped', { mode, reason: 'held' })
    return 0
  }
  const startedAtMs = Date.now()
  const beforeSnapshot = mode === dreamCommandName ? await readDreamMutationSnapshot(environment) : null
  try {
    const launchFiles = await writeSeparateLaunchFiles({ mode, selectMcpServers, environment })
    const claudeArguments = buildSeparateClaudeArguments({ mode, model, fallbackModel, strictMcpConfig, ...launchFiles })
    const { stdout } = await executeFile(environment.GLISSA_CLAUDE_COMMAND || 'claude', claudeArguments, {
      cwd: resolveGlissaDataDirectory(environment),
      env: buildSeparateRunEnvironment(mode, environment),
      timeout: separateRunTimeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: separateRunMaximumOutputBytes,
    })
    const runOutcome = readRunOutcome(stdout)
    const mutatedWithoutReport = runOutcome?.is_error === false ? false : await checkDreamMutatedWithoutReport(mode, environment, beforeSnapshot)
    return logSeparateRunOutcome({ mode, runOutcome, startedAtMs, failureReason: null, mutatedWithoutReport })
  } catch (error) {
    const failureReason = error?.killed ? 'timed out' : String(error?.code ?? error?.message ?? 'unknown')
    const mutatedWithoutReport = await checkDreamMutatedWithoutReport(mode, environment, beforeSnapshot)
    return logSeparateRunOutcome({ mode, runOutcome: readRunOutcome(error?.stdout ?? ''), startedAtMs, failureReason, mutatedWithoutReport })
  }
}
