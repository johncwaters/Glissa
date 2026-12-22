import { isCalendarDate } from './calendar-date.mjs'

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

export function findInstantAtLocalTime(calendarDate, minutesAfterMidnight, timeZone) {
  const readLocalTimestamp = (timestamp) => {
    const localTime = getLocalDateAndMinutes(new Date(timestamp), timeZone)
    return Date.parse(localTime.calendarDate) + localTime.minutesAfterMidnight * 60_000
  }
  const localTimestamp = Date.parse(calendarDate) + minutesAfterMidnight * 60_000
  const nearbyTimestamps = [-1, 0, 1].map((dayOffset) => localTimestamp + dayOffset * 86_400_000)
  const offsets = nearbyTimestamps.map((timestamp) => readLocalTimestamp(timestamp) - timestamp)
  const matchingTimestamps = offsets.map((offsetMs) => localTimestamp - offsetMs).filter((timestamp) => readLocalTimestamp(timestamp) === localTimestamp)
  return matchingTimestamps.length === 0 ? null : new Date(Math.min(...matchingTimestamps))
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
