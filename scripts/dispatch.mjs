import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isMainModule, runCommandLine } from './command-line.mjs'
import { getChangelogFilePath, getContentFilePath, isChangelogPostDue } from './content.mjs'
import { resolveDataPath, resolveGlissaConfigFilePath, resolveRepositoryPath } from '../lib/glissa-paths.mjs'
import { isModuleEnabled, readGlissaConfig } from './glissa-config.mjs'
import { dreamCommandName } from './dispatch-modes.mjs'
import { runSeparateClaudeRun, separateRunsByMode } from './dispatch-separate.mjs'
import { logEvent } from './log.mjs'
import { isMoneyMessageDue } from './money.mjs'
import { getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { resolveOperatorTimeZone, surfaceWindow } from './operator-time-zone.mjs'
import { getProfileDirectory, parseProfileLine } from './profile.mjs'
import { getDueTasks, getLatestTaskDoneTimeMs, getTaskFilePath } from './tasks.mjs'
import { getWatchStateFilePath, pollTrackedFlights, readWatchState, runWatchCommand } from './watch.mjs'
import {
  acceptedDispatchAnswer,
  alreadyQueuedDispatchAnswer,
  heldDispatchAnswer,
  queuedDispatchAnswer,
  readServeState,
  rejectedDispatchAnswerPrefix,
  resolveGlissaDirectories,
  resolveDispatchSocketPath,
  resolveServeStateFilePath,
} from './serve.mjs'

async function readLastDispatchTime({ mode, environment }) {
  const { stateDirectory } = resolveGlissaDirectories(environment)
  const serveState = await readServeState(resolveServeStateFilePath(stateDirectory))
  const lastDispatchTime = new Date(serveState.lastDispatchAt[mode])
  if (Number.isNaN(lastDispatchTime.getTime())) return null
  return lastDispatchTime
}

const executeFile = promisify(execFile)
const mailSearchTimeoutMs = 60_000
const flightStatusTimeoutMs = 60_000
const sameFlightWindowMs = 6 * 3_600_000
const situationMaximumAgeMs = 86_400_000
const surfaceSpacingMs = 90 * 60_000
const meetingLeadMs = 10 * 60_000
const longestMeetingMs = 6 * 3_600_000
const calendarReadTimeoutMs = 60_000
const pushedTaskKinds = new Set(['reminder', 'hunt'])

async function readModifiedTimeMs(filePath) {
  try {
    return (await stat(filePath)).mtimeMs
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function isSituationPruningDue({ environment, now }) {
  const situationModifiedTimeMs = await readModifiedTimeMs(resolveDataPath(environment, 'context', 'situation.md'))
  if (situationModifiedTimeMs === null) return true
  if (now.getTime() - situationModifiedTimeMs > situationMaximumAgeMs) return true
  const latestTaskDoneTimeMs = await getLatestTaskDoneTimeMs(getTaskFilePath(environment))
  return latestTaskDoneTimeMs !== null && latestTaskDoneTimeMs > situationModifiedTimeMs
}

const ignoredMailSendersFieldName = 'Ignored mail senders'
const gmailSenderPattern = /^[^\s()"{}]+$/

async function readIgnoredMailSendersClause({ profileDirectory, now }) {
  let briefsProfileText
  try {
    briefsProfileText = await readFile(join(profileDirectory, 'briefs.md'), 'utf8')
  } catch {
    return ''
  }
  const ignoredSendersField = briefsProfileText.split(/\r?\n/).map(parseProfileLine)
    .find((profileField) => profileField?.fieldName === ignoredMailSendersFieldName && profileField.provenance === 'stated')
  const { calendarDate: localCalendarDate } = getLocalDateAndMinutes(now, resolveOperatorTimeZone({ profileDirectory, now }))
  if (ignoredSendersField?.untilDate && ignoredSendersField.untilDate < localCalendarDate) return ''
  const ignoredSenders = (ignoredSendersField?.value ?? '').split(',').map((sender) => sender.trim()).filter((sender) => gmailSenderPattern.test(sender))
  if (ignoredSenders.length === 0) return ''
  return ` -from:(${ignoredSenders.join(' OR ')})`
}

async function hasMailAfterCursor({ accountAlias, afterEpochSeconds, ignoredMailSendersClause, environment }) {
  const mailSearchCommand = environment.GLISSA_MAIL_SEARCH_COMMAND || resolveRepositoryPath('scripts', 'gog-calendar.sh')
  const { stdout } = await executeFile(mailSearchCommand, [
    '--account', accountAlias, '--readonly', '--enable-commands-exact', 'gmail.search', '--no-input',
    'gmail', 'search', `after:${afterEpochSeconds}${ignoredMailSendersClause}`, '--max', '1', '--json', '--results-only',
  ], { env: environment, timeout: mailSearchTimeoutMs })
  const threads = JSON.parse(stdout)
  if (!Array.isArray(threads)) throw new Error('mail search output is not a list')
  return threads.length > 0
}

async function advanceWatchCursorWithoutNewMail({ accountAlias, checkedAt, environment }) {
  const exitCode = await runWatchCommand(['advance', '--stdin'], {
    watchStateFilePath: getWatchStateFilePath(environment),
    readStandardInput: async () => JSON.stringify({ account: accountAlias, checkedAt }),
  })
  if (exitCode !== 0) throw new Error(`watch advance exited ${exitCode}`)
}

async function seedWatchCursors({ accountAliases, environment }) {
  const exitCode = await runWatchCommand(['cursor', '--json', ...accountAliases.flatMap((accountAlias) => ['--seed', accountAlias])], {
    watchStateFilePath: getWatchStateFilePath(environment),
    writeOutput: () => {},
  })
  if (exitCode !== 0) throw new Error(`watch cursor exited ${exitCode}`)
}

function findStatusNearestDeparture(flightStatuses, departsAt) {
  const departureMs = new Date(departsAt).getTime()
  const distanceFromDeparture = (flightStatus) => Math.abs(new Date(flightStatus.scheduled_out).getTime() - departureMs)
  return flightStatuses
    .filter((flightStatus) => typeof flightStatus?.scheduled_out === 'string' && distanceFromDeparture(flightStatus) <= sameFlightWindowMs)
    .sort((firstStatus, secondStatus) => distanceFromDeparture(firstStatus) - distanceFromDeparture(secondStatus))[0] ?? null
}

async function readFlightStatusFromTravel({ environment, flight, departsAt }) {
  const travelCommand = environment.GLISSA_TRAVEL_COMMAND
  const [command, commandArguments] = travelCommand ? [travelCommand, ['status', '--stdin']] : [process.execPath, [resolveRepositoryPath('scripts', 'travel.mjs'), 'status', '--stdin']]
  try {
    const statusRun = executeFile(command, commandArguments, { env: environment, timeout: flightStatusTimeoutMs })
    statusRun.child.stdin.end(JSON.stringify({ flight, date: new Date(departsAt).toISOString().slice(0, 10) }))
    const { stdout } = await statusRun
    const flightStatuses = JSON.parse(stdout).flights
    return Array.isArray(flightStatuses) ? findStatusNearestDeparture(flightStatuses, departsAt) : null
  } catch (error) {
    logEvent('dispatch', 'flight_status_failed', { flight, reason: String(error?.code ?? error?.message ?? 'unknown') })
    return null
  }
}

async function hasTrackedFlightChange({ environment, now }) {
  try {
    return await pollTrackedFlights({
      watchStateFilePath: getWatchStateFilePath(environment),
      now,
      readFlightStatus: (flight, departsAt) => readFlightStatusFromTravel({ environment, flight, departsAt }),
    })
  } catch (error) {
    logEvent('dispatch', 'flight_poll_failed', { reason: String(error?.code ?? error?.message ?? 'unknown') })
    return false
  }
}

async function findWatchWork({ environment, now, profileDirectory }) {
  const hasFlightChange = await hasTrackedFlightChange({ environment, now })
  return { hasFlightChange, hasMailWork: await hasMailWorkForWatch({ environment, now, profileDirectory }) }
}

async function hasMailWorkForWatch({ environment, now, profileDirectory }) {
  let accountAliases
  let watchState
  try {
    accountAliases = readGlissaConfig(resolveGlissaConfigFilePath(environment)).accounts.map(({ alias }) => alias)
    watchState = await readWatchState(getWatchStateFilePath(environment))
  } catch {
    return true
  }
  const unseededAccountAliases = accountAliases.filter((accountAlias) => !Object.hasOwn(watchState.accounts, accountAlias))
  if (unseededAccountAliases.length > 0) {
    try {
      await seedWatchCursors({ accountAliases: unseededAccountAliases, environment })
      watchState = await readWatchState(getWatchStateFilePath(environment))
    } catch {
      return true
    }
  }
  const checkedAt = now.toISOString()
  const ignoredMailSendersClause = await readIgnoredMailSendersClause({ profileDirectory, now })
  let hasNewMail = false
  for (const accountAlias of accountAliases) {
    const afterEpochSeconds = Math.floor(new Date(watchState.accounts[accountAlias].checkedAt).getTime() / 1_000)
    try {
      if (await hasMailAfterCursor({ accountAlias, afterEpochSeconds, ignoredMailSendersClause, environment })) {
        hasNewMail = true
        continue
      }
      await advanceWatchCursorWithoutNewMail({ accountAlias, checkedAt, environment })
    } catch (error) {
      logEvent('dispatch', 'watch_check_failed', { account: accountAlias, reason: String(error?.code ?? error?.message ?? 'unknown') })
    }
  }
  if (hasNewMail) return true
  try {
    return await isSituationPruningDue({ environment, now })
  } catch {
    return true
  }
}

function isBusyCalendarEvent(calendarEvent) {
  if (!calendarEvent?.start?.dateTime) return false
  if (calendarEvent.transparency === 'transparent' || calendarEvent.status === 'cancelled') return false
  if (calendarEvent.eventType === 'workingLocation') return false
  if (Date.parse(calendarEvent.end?.dateTime) - Date.parse(calendarEvent.start.dateTime) > longestMeetingMs) return false
  const ownAttendance = (calendarEvent.attendees ?? []).find((attendee) => attendee?.self)
  if (!ownAttendance) return true
  return ownAttendance.organizer === true || ['accepted', 'tentative'].includes(ownAttendance.responseStatus)
}

async function isOperatorBusy({ environment, now }) {
  let accountAliases
  try {
    accountAliases = readGlissaConfig(resolveGlissaConfigFilePath(environment)).accounts.map(({ alias }) => alias)
  } catch {
    return false
  }
  const calendarCommand = environment.GLISSA_CALENDAR_COMMAND || resolveRepositoryPath('scripts', 'gog-calendar.sh')
  const busyByAccount = await Promise.all(accountAliases.map(async (accountAlias) => {
    try {
      const { stdout } = await executeFile(calendarCommand, [
        '--account', accountAlias, '--readonly', '--enable-commands-exact', 'calendar.events', '--no-input',
        'calendar', 'events', '--from', now.toISOString(), '--to', new Date(now.getTime() + meetingLeadMs).toISOString(), '--json', '--results-only',
      ], { env: environment, timeout: calendarReadTimeoutMs })
      const calendarEvents = JSON.parse(stdout)
      return Array.isArray(calendarEvents) && calendarEvents.some(isBusyCalendarEvent)
    } catch (error) {
      logEvent('dispatch', 'calendar_check_failed', { account: accountAlias, reason: String(error?.code ?? error?.message ?? 'unknown') })
      return false
    }
  }))
  return busyByAccount.some(Boolean)
}

async function hasPendingSurfaceItem({ environment, now, lastSurfaceTime, localCalendarDate, timeZone }) {
  if (!lastSurfaceTime || getLocalDateAndMinutes(lastSurfaceTime, timeZone).calendarDate !== localCalendarDate) return true
  const dueTasks = await getDueTasks(getTaskFilePath(environment), now)
  if (dueTasks.some((task) => !pushedTaskKinds.has(task.kind))) return true
  const situationModifiedTimeMs = await readModifiedTimeMs(resolveDataPath(environment, 'context', 'situation.md'))
  return situationModifiedTimeMs !== null && situationModifiedTimeMs > lastSurfaceTime.getTime()
}

async function isSurfaceMoment({ environment, now, profileDirectory }) {
  const timeZone = resolveOperatorTimeZone({ profileDirectory, now })
  const { calendarDate: localCalendarDate, minutesAfterMidnight } = getLocalDateAndMinutes(now, timeZone)
  if (minutesAfterMidnight < surfaceWindow.startMinutes || minutesAfterMidnight >= surfaceWindow.endMinutes) return false
  let lastSurfaceTime
  try {
    lastSurfaceTime = await readLastDispatchTime({ mode: 'surface', environment })
  } catch {
    logEvent('dispatch', 'state_unreadable', { mode: 'surface' })
    return false
  }
  if (lastSurfaceTime && now.getTime() - lastSurfaceTime.getTime() < surfaceSpacingMs) return false
  if (!(await hasPendingSurfaceItem({ environment, now, lastSurfaceTime, localCalendarDate, timeZone }))) return false
  return !(await isOperatorBusy({ environment, now }))
}

function isModuleOn(environment, moduleName) {
  try {
    return isModuleEnabled(readGlissaConfig(resolveGlissaConfigFilePath(environment)), moduleName)
  } catch {
    return false
  }
}

async function isModuleMessageDue({ mode, moduleName, environment, isDue }) {
  if (isModuleOn(environment, moduleName)) return isDue()
  logEvent('dispatch', 'skipped', { mode, reason: 'module off' })
  return false
}

async function runWatchTick({ environment, now, profileDirectory }) {
  const { hasFlightChange, hasMailWork } = await findWatchWork({ environment, now, profileDirectory })
  const flightExitCode = hasFlightChange ? await sendModeToSession('flights', environment) : 0
  const mailExitCode = hasMailWork ? await runSeparateClaudeRun({ mode: 'watch', ...separateRunsByMode.watch, environment, now }) : 0
  return Math.max(flightExitCode, mailExitCode)
}

function sendModeToSession(mode, environment) {
  const { runtimeDirectory } = resolveGlissaDirectories(environment)
  if (!runtimeDirectory) {
    logEvent('dispatch', 'failed', { mode, reason: 'no runtime directory' })
    return 3
  }
  return new Promise((resolve) => {
    const connection = createConnection(resolveDispatchSocketPath(runtimeDirectory))
    let hasFinished = false
    let answerText = ''
    let responseTimeout
    const finish = (exitCode, event, reason = null, answer = null) => {
      if (hasFinished) return
      hasFinished = true
      clearTimeout(responseTimeout)
      const eventFields = { mode }
      if (reason !== null) eventFields.reason = reason
      if (answer !== null) eventFields.answer = answer
      logEvent('dispatch', event, eventFields)
      connection.destroy()
      resolve(exitCode)
    }
    responseTimeout = setTimeout(() => finish(3, 'failed', 'no answer'), 5_000)
    connection.once('error', () => finish(3, 'failed', 'socket unavailable'))
    connection.once('connect', () => {
      connection.write(`${mode}\n`)
    })
    connection.on('data', (chunk) => {
      answerText += chunk
      const newlineIndex = answerText.indexOf('\n')
      if (newlineIndex === -1) return
      const answerLine = answerText.slice(0, newlineIndex).replace(/\r$/, '')
      if ([acceptedDispatchAnswer, queuedDispatchAnswer, alreadyQueuedDispatchAnswer, heldDispatchAnswer].includes(answerLine)) {
        finish(0, 'sent', null, answerLine)
        return
      }
      if (answerLine.startsWith(rejectedDispatchAnswerPrefix)) {
        finish(4, 'failed', answerLine.slice(rejectedDispatchAnswerPrefix.length), 'rejected')
        return
      }
      finish(3, 'failed', 'invalid answer')
    })
    connection.once('end', () => {
      if (!hasFinished) finish(3, 'failed', 'no answer')
    })
  })
}

async function isModeDueToSend(mode, { environment, now, profileDirectory, isMoneyDue }) {
  if (mode === 'tasks') return (await getDueTasks(getTaskFilePath(environment), now)).some((task) => pushedTaskKinds.has(task.kind))
  if (mode === 'changelog') {
    return isModuleMessageDue({
      mode, moduleName: 'changelog', environment,
      isDue: () => isChangelogPostDue({ contentFilePath: getContentFilePath(environment), changelogFilePath: getChangelogFilePath(environment), now }),
    })
  }
  if (mode === 'money') return isModuleMessageDue({ mode, moduleName: 'wallet', environment, isDue: () => isMoneyDue({ environment, now }) })
  if (mode === 'surface') return isSurfaceMoment({ environment, now, profileDirectory })
  return true
}

function isNestedRuntimeSession(environment) {
  return environment.GLISSA_RUNTIME_SESSION === '1' || environment.GLISSA_DREAM_SESSION === '1'
}

export async function runDispatch(commandArguments, { environment = process.env, now = new Date(), profileDirectory = getProfileDirectory(environment), isMoneyDue = isMoneyMessageDue } = {}) {
  const [mode] = commandArguments
  if (!mode) return 2
  if (isNestedRuntimeSession(environment)) {
    logEvent('dispatch', 'failed', { mode, reason: 'nested runtime session' })
    return 2
  }
  if (mode === 'watch') return runWatchTick({ environment, now, profileDirectory })
  if (mode === dreamCommandName) return runSeparateClaudeRun({ mode, ...separateRunsByMode[dreamCommandName], environment, now })
  if (!(await isModeDueToSend(mode, { environment, now, profileDirectory, isMoneyDue }))) return 0
  return sendModeToSession(mode, environment)
}

if (isMainModule(import.meta.url)) runCommandLine(runDispatch)
