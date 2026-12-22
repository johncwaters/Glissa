const millisecondsPerDay = 86_400_000

export function isCalendarDate(dateText) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return false
  const [year, month, day] = dateText.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export function addDays(calendarDate, dayCount) {
  return new Date(Date.parse(calendarDate) + dayCount * millisecondsPerDay).toISOString().slice(0, 10)
}

export function countDaysBetween(earlierDate, laterDate) {
  return Math.round((Date.parse(laterDate) - Date.parse(earlierDate)) / millisecondsPerDay)
}

export function formatMachineCalendarDate(now) {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}
