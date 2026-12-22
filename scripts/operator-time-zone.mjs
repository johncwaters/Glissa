import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMainModule, runCommandLine } from './command-line.mjs'
import { getProfileDirectory, parseProfileLine } from './profile.mjs'
import { isCalendarDate } from '../lib/calendar-date.mjs'
import { resolveGlissaConfigFilePath } from '../lib/glissa-paths.mjs'
import { readJsonFileSync } from '../lib/json-file.mjs'
import { formatLocalTimestamp, formatUtcOffset, getLocalDateAndMinutes, isValidTimeZone } from '../lib/time-zone.mjs'

export const surfaceWindow = { startMinutes: 7 * 60, endMinutes: 21 * 60 }

const timeZoneFieldNamePattern = /^Time zone from (\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3])([0-5]\d)([+-])(\d{2})(\d{2}))?$/

function parseStatedTimeZoneLine(profileLine) {
  const profileField = parseProfileLine(profileLine)
  if (profileField?.kind !== 'fact' || profileField.provenance !== 'stated') return null
  const fieldNameMatch = timeZoneFieldNamePattern.exec(profileField.fieldName)
  if (!fieldNameMatch) return null
  const [, fromDate, departureHour, departureMinute, offsetSign, offsetHours, offsetMinutes] = fieldNameMatch
  const { value: timeZone, untilDate } = profileField
  if (!isCalendarDate(fromDate) || !isValidTimeZone(timeZone)) return null
  if (untilDate && !isCalendarDate(untilDate)) return null
  const startOfFromDateMs = Date.parse(`${fromDate}T00:00:00Z`)
  if (!departureHour) return { fromDate, departureInstantMs: null, orderingInstantMs: startOfFromDateMs, timeZone, untilDate }
  const departureInstantMs = Date.parse(`${fromDate}T${departureHour}:${departureMinute}:00${offsetSign}${offsetHours}:${offsetMinutes}`)
  if (Number.isNaN(departureInstantMs)) return null
  return { fromDate, departureInstantMs, orderingInstantMs: departureInstantMs, timeZone, untilDate }
}

function readStatedTimeZoneLines(profileDirectory) {
  let profileFileNames
  try {
    profileFileNames = readdirSync(profileDirectory, { withFileTypes: true })
      .filter((directoryEntry) => directoryEntry.isFile() && directoryEntry.name.endsWith('.md'))
      .map((directoryEntry) => directoryEntry.name)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return profileFileNames.flatMap((profileFileName) => readFileSync(join(profileDirectory, profileFileName), 'utf8')
    .split(/\r?\n/)
    .map(parseStatedTimeZoneLine)
    .filter(Boolean))
}

const warnedHomeTimeZoneProblems = new Set()

function warnOnceAboutHomeTimeZone(problem, machineTimeZone) {
  if (!warnedHomeTimeZoneProblems.has(problem)) process.stderr.write(`operator-time-zone: ${problem}; using this machine's zone ${machineTimeZone}\n`)
  warnedHomeTimeZoneProblems.add(problem)
}

function readMachineTimeZone() {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions()
  return timeZone && isValidTimeZone(timeZone) ? timeZone : 'UTC'
}

function readHomeTimeZone() {
  const machineTimeZone = readMachineTimeZone()
  const configFilePath = resolveGlissaConfigFilePath()
  try {
    const homeTimeZone = readJsonFileSync(configFilePath)?.homeTimeZone
    if (homeTimeZone === undefined) return machineTimeZone
    if (isValidTimeZone(homeTimeZone)) return homeTimeZone
    warnOnceAboutHomeTimeZone(`homeTimeZone ${JSON.stringify(homeTimeZone)} in ${configFilePath} is not a valid IANA zone`, machineTimeZone)
  } catch (error) {
    if (error?.code !== 'ENOENT') warnOnceAboutHomeTimeZone(`${configFilePath} could not be read`, machineTimeZone)
  }
  return machineTimeZone
}

export function resolveOperatorTimeZone({ profileDirectory = getProfileDirectory(), now = new Date() } = {}) {
  const timeZoneLinesInStartOrder = readStatedTimeZoneLines(profileDirectory)
    .sort((firstLine, secondLine) => firstLine.orderingInstantMs - secondLine.orderingInstantMs)
  let timeZoneInEffect = readHomeTimeZone()
  for (const { fromDate, departureInstantMs, timeZone, untilDate } of timeZoneLinesInStartOrder) {
    if (departureInstantMs !== null && now.getTime() < departureInstantMs) break
    if (departureInstantMs === null && fromDate > getLocalDateAndMinutes(now, timeZoneInEffect).calendarDate) break
    if (untilDate && untilDate < getLocalDateAndMinutes(now, timeZone).calendarDate) continue
    timeZoneInEffect = timeZone
  }
  return timeZoneInEffect
}

export function runOperatorTimeZone(commandArguments, { now = new Date(), profileDirectory = getProfileDirectory(), writeOutput = console.log } = {}) {
  if (commandArguments.length > 0) throw new Error('operator-time-zone.mjs takes no arguments')
  const timeZone = resolveOperatorTimeZone({ profileDirectory, now })
  writeOutput(`${timeZone} ${formatUtcOffset(now, timeZone)} ${formatLocalTimestamp(now, timeZone)}`)
  return 0
}

if (isMainModule(import.meta.url)) runCommandLine(runOperatorTimeZone)
