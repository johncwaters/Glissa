import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'
import { averageMonthDays, chargeClasses, classifyRecords, findMedian, formatMoney, matchesRule } from './money-math.mjs'

const minDaysBetween = 6
const maxGapDrift = 0.15
const minSteadyShare = 0.75
const minAlikeShare = 0.7
const minAlikeCharges = 3
const minVariedCharges = 5
const minUnusualPeriodCharges = 6
const billingPeriodDays = [7, 14, 28, 30.44, 91, 182, 365]
const maxPeriodDrift = 0.08
const yearlyGapDays = { min: 355, max: 375 }
const maxOverdueDays = 45

function keepWords(text) {
  return (text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word && !/\p{N}/u.test(word)).join(' ')
}

function getSellerKey({ payee, note, currency }) {
  const words = [keepWords(payee), keepWords(note)]
  const seller = words.some(Boolean) ? words : [(payee ?? note ?? '').toLowerCase().trim()]
  return seller.some(Boolean) ? JSON.stringify([currency, ...seller]) : null
}

function isBillingPeriod(days) {
  return billingPeriodDays.some((periodDays) => Math.abs(days - periodDays) <= Math.max(1, periodDays * maxPeriodDrift))
}

function findSteadyGap(days, amounts) {
  const gaps = days.slice(1).map((day, dayIndex) => countDaysBetween(days[dayIndex], day))
  const areAmountsAlike = Math.min(...amounts) >= Math.max(...amounts) * minAlikeShare
  if (gaps.length === 1) return areAmountsAlike && gaps[0] >= yearlyGapDays.min && gaps[0] <= yearlyGapDays.max ? gaps[0] : null
  if (days.length < (areAmountsAlike ? minAlikeCharges : minVariedCharges)) return null
  const medianGap = findMedian(gaps)
  if (medianGap < minDaysBetween || (days.length < minUnusualPeriodCharges && !isBillingPeriod(medianGap))) return null
  const steadyGaps = gaps.filter((gap) => Math.abs(gap - medianGap) <= medianGap * maxGapDrift)
  return steadyGaps.length >= gaps.length * minSteadyShare ? Math.round(medianGap) : null
}

function measureRepeat(charges, today) {
  const chargesByDay = Map.groupBy(charges, ({ day }) => day)
  const days = [...chargesByDay.keys()].sort((firstDay, secondDay) => firstDay.localeCompare(secondDay))
  const amounts = days.map((day) => Math.round(chargesByDay.get(day).reduce((total, { amount }) => total - amount * 100, 0)) / 100)
  const daysBetween = findSteadyGap(days, amounts)
  if (daysBetween === null) return null
  const lastDay = days.at(-1)
  const nextDay = addDays(lastDay, daysBetween)
  if (countDaysBetween(nextDay, today) > Math.min(daysBetween / 2, maxOverdueDays)) return null
  const amount = amounts.at(-1)
  return { charges, lastCharge: chargesByDay.get(lastDay)[0], amount, daysBetween, firstDay: days[0], lastDay, nextDay, monthlyCost: Math.round((amount / daysBetween) * averageMonthDays * 100) / 100 }
}

function listRepeatsOfSeller(charges, today) {
  const sameAmountRepeats = [...Map.groupBy(charges, ({ amount }) => amount).values()].map((sameAmountCharges) => measureRepeat(sameAmountCharges, today)).filter((repeat) => repeat !== null)
  const repeatedCharges = new Set(sameAmountRepeats.flatMap((repeat) => repeat.charges))
  if (repeatedCharges.size === charges.length) return sameAmountRepeats
  const wholeRepeat = measureRepeat(charges, today)
  if (wholeRepeat) return [wholeRepeat]
  const isMostlyRepeating = ({ firstDay, lastDay }) => {
    const chargesInSpan = charges.filter(({ day }) => day >= firstDay && day <= lastDay)
    return chargesInSpan.filter((charge) => repeatedCharges.has(charge)).length * 2 >= chargesInSpan.length
  }
  return sameAmountRepeats.filter((repeat) => isMostlyRepeating(repeat) || (repeat.charges.length >= minUnusualPeriodCharges && isBillingPeriod(repeat.daysBetween)))
}

function findRepeatName({ charges, lastCharge }, { repeats, rules, debts }) {
  const savedNames = [...repeats, ...rules.filter(({ payee, note }) => payee || note), ...debts.filter(({ payee }) => payee).map(({ name, payee }) => ({ name, payee }))]
  const isNamedBy = (savedName) => matchesRule(savedName, lastCharge) && (savedName.amount === undefined || charges.some(({ amount }) => amount === -savedName.amount))
  return savedNames.find(isNamedBy)?.name ?? null
}

export function findRepeatingCharges(ledger, today) {
  const charges = classifyRecords(ledger).filter((record) => record.amount < 0 && chargeClasses.has(record.class) && getSellerKey(record) !== null)
  return [...Map.groupBy(charges, getSellerKey).values()]
    .flatMap((chargesOfSeller) => listRepeatsOfSeller(chargesOfSeller, today))
    .map((repeat) => ({ ...repeat, name: findRepeatName(repeat, ledger) }))
    .sort((firstRepeat, secondRepeat) => firstRepeat.nextDay.localeCompare(secondRepeat.nextDay))
}

function formatInCurrency(amount, currency) {
  return currency === 'USD' ? formatMoney(amount) : `${amount.toFixed(2)} ${currency}`
}

export function describeRepeatingCharges(ledger, today) {
  const accountNameById = new Map(ledger.accounts.map(({ id, name }) => [id, name]))
  const repeats = findRepeatingCharges(ledger, today)
  const lines = repeats.map(({ name, amount, daysBetween, lastDay, nextDay, lastCharge }) => {
    const nextText = nextDay < today ? `expected about ${nextDay}, not in Wallet yet` : `next about ${nextDay}`
    return `${name ?? 'unnamed'}: ${formatInCurrency(amount, lastCharge.currency)} every ${daysBetween} days, last ${lastDay}, ${nextText}, ${accountNameById.get(lastCharge.accountId) ?? 'unknown account'}`
  })
  const totals = [...Map.groupBy(repeats, ({ lastCharge }) => lastCharge.currency)].map(([currency, repeatsInCurrency]) =>
    `All repeating charges at their latest amounts: about ${formatInCurrency(repeatsInCurrency.reduce((total, { monthlyCost }) => total + monthlyCost, 0), currency)} a month`)
  return [...lines, ...totals]
}
