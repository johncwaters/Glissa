import { execFile } from 'node:child_process'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  canonicalDirectory,
  findMoneyDirectoryOutsideSandboxDenials,
  resolveDataPath,
  resolveGlissaConfigDirectory,
  resolveGlissaConfigFilePath,
  resolveGlissaDataDirectory,
  resolveRepositoryPath,
} from '../lib/glissa-paths.mjs'
import { readJsonFile, writePrivateFileAtomically } from '../lib/json-file.mjs'
import { isHoldActive } from '../lib/serve-hold.mjs'
import { formatUtcOffset, getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { dreamCommandName, promptsByMode } from './dispatch-modes.mjs'
import { readGlissaConfig } from './glissa-config.mjs'
import { logEvent } from './log.mjs'
import { resolveOperatorTimeZone } from './operator-time-zone.mjs'
import { getProfileDirectory } from './profile.mjs'
import { readPersonaText, readServeState, renderMcpServers, renderSystemPrompt, resolveGlissaDirectories, resolveServeStateFilePath } from './serve.mjs'
import { getTaskFilePath } from './tasks.mjs'

const executeFile = promisify(execFile)
const separateRunTimeoutMs = 240_000
const separateRunMaximumOutputBytes = 16 * 1024 * 1024
const dreamCalendarCommandTimeoutMs = 30_000
const dreamCalendarPastPadDays = 15
const dreamCalendarFuturePadDays = 32
const dreamCalendarMaximumBytes = 48_000
const dreamCalendarMaximumErrorBytes = 12_000
const dreamCalendarMaxSummaryLength = 100
const dreamCalendarEventTypes = 'default,outOfOffice,focusTime,fromGmail'
const dreamCalendarTsvHeader = 'account\tcalendarId\tstartLocal\tendLocal\trsvp\tsummary\tid'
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

async function resolveDreamChatDirectories(dataDirectory, environment) {
  const candidateDirectories = [join(dataDirectory, 'context', 'chat')]
  if (environment.GLISSA_CHAT_LOG_DIR) candidateDirectories.push(resolve(environment.GLISSA_CHAT_LOG_DIR))
  const resolvedDirectories = new Set()
  for (const candidateDirectory of candidateDirectories) {
    resolvedDirectories.add(resolve(candidateDirectory))
    try {
      resolvedDirectories.add(await canonicalDirectory(candidateDirectory))
    } catch {
      continue
    }
  }
  return [...resolvedDirectories]
}

async function hardenDreamSettings(settings, dataDirectory, environment) {
  const chatDirectories = await resolveDreamChatDirectories(dataDirectory, environment)
  settings.permissions ??= {}
  settings.permissions.allow = [...dreamAllowedPermissions]
  settings.permissions.deny ??= []
  appendUniqueItems(settings.permissions.deny, [
    ...dreamExtraDeniedTools,
    ...chatDirectories.map((chatDirectory) => `Read(${chatDirectory}/**)`),
    'Read(context/chat/**)',
  ])
  settings.sandbox ??= {}
  settings.sandbox.excludedCommands = []
  settings.sandbox.filesystem ??= {}
  settings.sandbox.filesystem.denyRead ??= []
  appendUniqueItems(settings.sandbox.filesystem.denyRead, chatDirectories)
  settings.sandbox.network ??= {}
  settings.sandbox.network.allowedDomains = []
}

function shiftCalendarDate(calendarDate, dayOffset) {
  const shiftedDate = new Date(`${calendarDate}T00:00:00Z`)
  shiftedDate.setUTCDate(shiftedDate.getUTCDate() + dayOffset)
  return shiftedDate.toISOString().slice(0, 10)
}

function buildDreamCalendarWindow(environment, now) {
  const timeZone = resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })
  const { calendarDate } = getLocalDateAndMinutes(now, timeZone)
  const utcOffset = formatUtcOffset(now, timeZone)
  return {
    from: `${shiftCalendarDate(calendarDate, -dreamCalendarPastPadDays)}T00:00:00${utcOffset}`,
    to: `${shiftCalendarDate(calendarDate, dreamCalendarFuturePadDays)}T00:00:00${utcOffset}`,
  }
}

async function readAllowedSecondaryCalendarIds(dataDirectory, environment) {
  const allowFilePath = environment.GLISSA_CALENDAR_ALLOW_FILE || join(dataDirectory, 'calendar-allow.json')
  try {
    const allowFile = await readJsonFile(allowFilePath)
    if (!Array.isArray(allowFile?.calendarIds)) throw new Error('calendarIds must be an array')
    const secondaryIds = [...new Set(allowFile.calendarIds.filter((calendarId) => typeof calendarId === 'string' && calendarId.length > 0 && calendarId !== 'primary'))]
    return { secondaryIds, errorLine: null }
  } catch (error) {
    if (error?.code === 'ENOENT') return { secondaryIds: [], errorLine: null }
    const reason = describeCalendarError(error)
    logEvent('dispatch', 'dream_calendar_failed', { account: 'all', calendar: 'calendar-allow.json', reason })
    return { secondaryIds: [], errorLine: `# error calendar-allow.json: ${reason}` }
  }
}

function sanitizeTsvCell(cellValue, maximumLength = 200) {
  return String(cellValue ?? '').replace(/[\t\r\n]+/g, ' ').trim().slice(0, maximumLength)
}

function describeCalendarError(error) {
  const rawReason = error?.killed ? 'timed out' : (error?.code ?? error?.message ?? 'unknown')
  return sanitizeTsvCell(rawReason, 120)
}

function isPrimaryCalendarEntry(calendar, accountEmail) {
  if (calendar?.primary === true) return true
  if (typeof accountEmail !== 'string' || typeof calendar?.id !== 'string') return false
  return calendar.id.toLowerCase() === accountEmail.toLowerCase()
}

async function discoverAccountCalendarIds({ calendarCommand, accountAlias, accountEmail, secondaryIds, environment }) {
  if (secondaryIds.length === 0) return { calendarIds: ['primary'], errorLine: null }
  try {
    const { stdout } = await executeFile(calendarCommand, [
      '--account', accountAlias, '--readonly', '--enable-commands-exact', 'calendar.calendars', '--no-input',
      'calendar', 'calendars', '--all', '--json', '--results-only',
    ], { env: environment, timeout: dreamCalendarCommandTimeoutMs, maxBuffer: separateRunMaximumOutputBytes })
    const calendars = JSON.parse(stdout)
    if (!Array.isArray(calendars)) throw new Error('calendar list output is not a list')
    const allowedSet = new Set(secondaryIds)
    const matchedIds = [...new Set(
      calendars
        .filter((calendar) => !isPrimaryCalendarEntry(calendar, accountEmail))
        .map((calendar) => calendar?.id)
        .filter((calendarId) => typeof calendarId === 'string' && allowedSet.has(calendarId)),
    )]
    return { calendarIds: ['primary', ...matchedIds], errorLine: null }
  } catch (error) {
    const reason = describeCalendarError(error)
    logEvent('dispatch', 'dream_calendar_failed', { account: accountAlias, calendar: 'calendar-list', reason })
    return { calendarIds: ['primary'], errorLine: `# error ${sanitizeTsvCell(accountAlias)} calendar-list: ${reason}` }
  }
}

function readEventRsvp(calendarEvent) {
  const ownAttendance = (calendarEvent.attendees ?? []).find((attendee) => attendee?.self)
  if (ownAttendance?.responseStatus) return ownAttendance.responseStatus
  return calendarEvent.organizer?.self === true ? 'organizer' : '-'
}

function readEventBound(localValue, boundObject) {
  return localValue ?? boundObject?.dateTime ?? boundObject?.date ?? ''
}

function formatCalendarEventRow(accountAlias, calendarId, calendarEvent) {
  return [
    sanitizeTsvCell(accountAlias),
    sanitizeTsvCell(calendarId),
    sanitizeTsvCell(readEventBound(calendarEvent.startLocal, calendarEvent.start)),
    sanitizeTsvCell(readEventBound(calendarEvent.endLocal, calendarEvent.end)),
    sanitizeTsvCell(readEventRsvp(calendarEvent)),
    sanitizeTsvCell(calendarEvent.summary, dreamCalendarMaxSummaryLength),
    sanitizeTsvCell(calendarEvent.id),
  ].join('\t')
}

async function fetchAccountCalendarRows({ calendarCommand, accountAlias, calendarId, window, environment }) {
  try {
    const { stdout } = await executeFile(calendarCommand, [
      '--account', accountAlias, '--readonly', '--enable-commands-exact', 'calendar.events', '--no-input',
      'calendar', 'events', calendarId, '--all-pages', '--max', '250', '--event-types', dreamCalendarEventTypes,
      '--from', window.from, '--to', window.to, '--json', '--results-only',
    ], { env: environment, timeout: dreamCalendarCommandTimeoutMs, maxBuffer: separateRunMaximumOutputBytes })
    const calendarEvents = JSON.parse(stdout)
    if (!Array.isArray(calendarEvents)) throw new Error('calendar events output is not a list')
    const rows = calendarEvents
      .filter((calendarEvent) => calendarEvent && calendarEvent.status !== 'cancelled' && calendarEvent.eventType !== 'workingLocation')
      .map((calendarEvent) => ({
        sortKey: String(readEventBound(calendarEvent.startLocal, calendarEvent.start)),
        line: formatCalendarEventRow(accountAlias, calendarId, calendarEvent),
      }))
    return { rows, errorLine: null }
  } catch (error) {
    const reason = describeCalendarError(error)
    logEvent('dispatch', 'dream_calendar_failed', { account: accountAlias, calendar: calendarId, reason })
    return { rows: [], errorLine: `# error ${sanitizeTsvCell(accountAlias)} ${sanitizeTsvCell(calendarId)}: ${reason}` }
  }
}

function boundCalendarErrorLines(errorLines) {
  const keptLines = []
  let totalBytes = 0
  const trailerBytes = Buffer.byteLength(`# truncated: omitted ${errorLines.length} error lines\n`)
  for (let lineIndex = 0; lineIndex < errorLines.length; lineIndex += 1) {
    const lineBytes = Buffer.byteLength(`${errorLines[lineIndex]}\n`)
    if (totalBytes + lineBytes + trailerBytes > dreamCalendarMaximumErrorBytes) {
      keptLines.push(`# truncated: omitted ${errorLines.length - lineIndex} error lines`)
      break
    }
    keptLines.push(errorLines[lineIndex])
    totalBytes += lineBytes
  }
  return keptLines
}

function renderBoundedDreamCalendarTsv({ window, errorLines, eventRows }) {
  const boundedErrorLines = boundCalendarErrorLines(errorLines)
  const headerLines = [`# Dream calendar window ${window.from} .. ${window.to}`, ...boundedErrorLines, dreamCalendarTsvHeader]
  const outputLines = [...headerLines]
  let totalBytes = Buffer.byteLength(`${headerLines.join('\n')}\n`)
  const reservedTrailerBytes = Buffer.byteLength(`# truncated: omitted ${eventRows.length} rows past ${dreamCalendarMaximumBytes} B cap\n`)
  for (let rowIndex = 0; rowIndex < eventRows.length; rowIndex += 1) {
    const rowBytes = Buffer.byteLength(`${eventRows[rowIndex].line}\n`)
    const isLastRow = rowIndex === eventRows.length - 1
    const requiredBytes = totalBytes + rowBytes + (isLastRow ? 0 : reservedTrailerBytes)
    if (requiredBytes > dreamCalendarMaximumBytes) {
      outputLines.push(`# truncated: omitted ${eventRows.length - rowIndex} rows past ${dreamCalendarMaximumBytes} B cap`)
      break
    }
    outputLines.push(eventRows[rowIndex].line)
    totalBytes += rowBytes
  }
  return `${outputLines.join('\n')}\n`
}

async function stageDreamCalendar({ dataDirectory, launchDirectory, config, environment, now }) {
  const calendarCommand = environment.GLISSA_CALENDAR_COMMAND || resolveRepositoryPath('scripts', 'gog-calendar.sh')
  const window = buildDreamCalendarWindow(environment, now)
  const { secondaryIds, errorLine: allowErrorLine } = await readAllowedSecondaryCalendarIds(dataDirectory, environment)
  const accountResults = await Promise.all(config.accounts.map(async ({ alias, email }) => {
    const { calendarIds, errorLine: listErrorLine } = await discoverAccountCalendarIds({ calendarCommand, accountAlias: alias, accountEmail: email, secondaryIds, environment })
    const calendarResults = await Promise.all(
      calendarIds.map((calendarId) => fetchAccountCalendarRows({ calendarCommand, accountAlias: alias, calendarId, window, environment })),
    )
    const errorLines = [listErrorLine, ...calendarResults.map(({ errorLine }) => errorLine)].filter(Boolean)
    const rows = calendarResults.flatMap(({ rows: calendarRows }) => calendarRows)
    return { errorLines, rows }
  }))
  const errorLines = [allowErrorLine, ...accountResults.flatMap((accountResult) => accountResult.errorLines)].filter(Boolean)
  const eventRows = accountResults
    .flatMap((accountResult) => accountResult.rows)
    .sort((firstRow, secondRow) => firstRow.sortKey.localeCompare(secondRow.sortKey))
  const calendarTsvText = renderBoundedDreamCalendarTsv({ window, errorLines, eventRows })
  await writePrivateFileAtomically(join(launchDirectory, 'dream-calendar.tsv'), calendarTsvText)
}

async function writeSeparateLaunchFiles({ mode, selectMcpServers, environment, now }) {
  const packageRoot = resolveRepositoryPath()
  const configDirectory = resolveGlissaConfigDirectory(environment)
  const dataDirectory = resolveGlissaDataDirectory(environment)
  const config = readGlissaConfig(resolveGlissaConfigFilePath(environment))
  const launchDirectory = join(dataDirectory, 'launch')
  await mkdir(launchDirectory, { recursive: true })
  const settings = await readJsonFile(join(packageRoot, 'systemd', 'glissa-settings.json'))
  delete settings.enabledPlugins
  applyMoneyDirectoryDenials(settings, environment)
  if (mode === dreamCommandName) await hardenDreamSettings(settings, dataDirectory, environment)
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
  if (mode === dreamCommandName) await stageDreamCalendar({ dataDirectory, launchDirectory, config, environment, now })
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
    const launchFiles = await writeSeparateLaunchFiles({ mode, selectMcpServers, environment, now })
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
