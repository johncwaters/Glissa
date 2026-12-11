import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isCalendarDate } from './calendar-date.mjs'
import { isMainModule, runCommandLine } from './command-line.mjs'
import { getProfileDirectory, parseProfileLine } from './profile.mjs'

export const surfaceWindow = { startMinutes: 7 * 60, endMinutes: 21 * 60 }

const timeZoneFieldNamePattern = /^Time zone from (\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3])([0-5]\d)([+-])(\d{2})(\d{2}))?$/
const monthNamesByShortName = { Sep: 'Sept' }

export function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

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

const warnedInvalidHomeTimeZones = new Set()

function readHomeTimeZone() {
  const configuredHomeTimeZone = process.env.GLISSA_HOME_TIME_ZONE
  if (!configuredHomeTimeZone) return 'UTC'
  if (isValidTimeZone(configuredHomeTimeZone)) return configuredHomeTimeZone
  if (!warnedInvalidHomeTimeZones.has(configuredHomeTimeZone)) process.stderr.write(`operator-time-zone: GLISSA_HOME_TIME_ZONE ${JSON.stringify(configuredHomeTimeZone)} is not a valid IANA zone; using UTC\n`)
  warnedInvalidHomeTimeZones.add(configuredHomeTimeZone)
  return 'UTC'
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

export function getLocalDateAndMinutes(now, timeZone) {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const valueByType = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]))
  const calendarDate = `${valueByType.year}-${valueByType.month}-${valueByType.day}`
  if (!isCalendarDate(calendarDate)) throw new Error('Local calendar date is invalid')
  return { calendarDate, minutesAfterMidnight: Number(valueByType.hour) * 60 + Number(valueByType.minute) }
}

export function formatLocalTimestamp(timestamp, timeZone) {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(timestamp))
  const valueByType = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]))
  const monthName = monthNamesByShortName[valueByType.month] || valueByType.month
  const minuteText = valueByType.minute === '00' ? '' : `:${valueByType.minute}`
  return `${valueByType.weekday} ${monthName} ${valueByType.day} ${valueByType.hour}${minuteText}${valueByType.dayPeriod.toLowerCase()}`
}

export function formatUtcOffset(now, timeZone) {
  const offsetName = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(now)
    .find(({ type }) => type === 'timeZoneName').value
  const offsetMatch = /^GMT([+-]\d{2}:\d{2})$/.exec(offsetName)
  return offsetMatch ? offsetMatch[1] : '+00:00'
}

export function runOperatorTimeZone(commandArguments, { now = new Date(), profileDirectory = getProfileDirectory(), writeOutput = console.log } = {}) {
  if (commandArguments.length > 0) throw new Error('operator-time-zone.mjs takes no arguments')
  const timeZone = resolveOperatorTimeZone({ profileDirectory, now })
  writeOutput(`${timeZone} ${formatUtcOffset(now, timeZone)} ${formatLocalTimestamp(now, timeZone)}`)
  return 0
}

if (isMainModule(import.meta.url)) runCommandLine(runOperatorTimeZone)
