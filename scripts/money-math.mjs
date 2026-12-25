import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'

const nearLimitShare = 0.8
const maxPayoffMonths = 600
const settledBalance = 0.005
export const maxMatchedDays = 5
export const averageMonthDays = 30.44
export const chargeClasses = new Set(['spending', 'fixed'])

export function addMonths(calendarMonth, monthCount) {
  const [year, month] = calendarMonth.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1 + monthCount, 1)).toISOString().slice(0, 7)
}

export function getWeekStart(calendarDate) {
  const daysAfterMonday = (new Date(`${calendarDate}T00:00:00Z`).getUTCDay() + 6) % 7
  return addDays(calendarDate, -daysAfterMonday)
}

export function getPeriod(periodKind, calendarDate) {
  if (periodKind === 'week') {
    const weekStart = getWeekStart(calendarDate)
    return { start: weekStart, end: addDays(weekStart, 6) }
  }
  const calendarMonth = calendarDate.slice(0, 7)
  return { start: `${calendarMonth}-01`, end: addDays(`${addMonths(calendarMonth, 1)}-01`, -1) }
}

export function formatMoney(amount) {
  return `${amount < 0 ? '-' : ''}$${Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function findMedian(numbers) {
  const sortedNumbers = numbers.toSorted((firstNumber, secondNumber) => firstNumber - secondNumber)
  const middleIndex = Math.floor(sortedNumbers.length / 2)
  return sortedNumbers.length % 2 === 1 ? sortedNumbers[middleIndex] : (sortedNumbers[middleIndex - 1] + sortedNumbers[middleIndex]) / 2
}

function sumAmounts(rows) {
  return Math.round(rows.reduce((total, row) => total + row.amount, 0) * 100) / 100
}

function isSameText(firstText, secondText) {
  return firstText.toLowerCase() === secondText.toLowerCase()
}

export function measureBudget(budget, classifiedRecords, period, today) {
  const spent = -sumAmounts(classifiedRecords.filter((row) =>
    !row.isTransferByRule && row.day >= period.start && row.day <= period.end
    && budget.categories.some((category) => isSameText(category, row.category))
  )) || 0
  const daysLeft = Math.max(0, countDaysBetween(today, period.end))
  return { name: budget.name, limit: budget.amount, spent, left: Math.round((budget.amount - spent) * 100) / 100, daysLeft, period, level: getBudgetLevel(budget.amount, spent, daysLeft) }
}

function getBudgetLevel(limit, spent, daysLeft) {
  if (spent > limit) return 'over'
  if (daysLeft > 0 && spent >= limit * nearLimitShare) return 'near'
  return 'quiet'
}

export function matchesRule(rule, row) {
  if (rule.payee && !(row.payee ?? '').toLowerCase().includes(rule.payee.toLowerCase())) return false
  if (rule.note && !(row.note ?? '').toLowerCase().includes(rule.note.toLowerCase())) return false
  if (rule.category && !isSameText(rule.category, row.category)) return false
  return !rule.accountId || rule.accountId === row.accountId
}

function isMarkedTransfer(record) {
  return record.isTransfer || isSameText(record.category, 'Transfer')
}

function listCardAccountIds(accounts) {
  return new Set(accounts.filter((account) => account.type === 'CreditCard').map((account) => account.id))
}

function getMatchKey(record) {
  return `${record.currency} ${Math.round(Math.abs(record.amount) * 100)}`
}

function isCashWithdrawal(record) {
  return record.amount < 0 && !record.isPaired && isMarkedTransfer(record) && /\batm\b|cash withdrawal/i.test(record.note ?? '')
}

function hasSameNote(outgoing, incoming) {
  return Boolean(outgoing.note) && isSameText(outgoing.note, incoming.note ?? '')
}

function areTwoSidesOfOneMove(outgoing, incoming, cardAccountIds) {
  if (incoming.accountId === outgoing.accountId || isSameText(incoming.category, 'Refunds')) return false
  if (cardAccountIds.has(incoming.accountId)) return isMarkedTransfer(outgoing) || /pymt|payment/i.test(incoming.note ?? '')
  if (isMarkedTransfer(outgoing) && isMarkedTransfer(incoming)) return true
  return (isMarkedTransfer(outgoing) || isMarkedTransfer(incoming)) && hasSameNote(outgoing, incoming)
}

function rankCertainty(record) {
  return Number(record.isPaired) + Number(isMarkedTransfer(record))
}

function findOwnTransferIds(records, cardAccountIds) {
  const incomingByKey = Map.groupBy(records.filter((record) => record.amount > 0), getMatchKey)
  const matchedIds = new Set()
  const cardNotes = new Set()
  const outgoingRecords = records
    .filter((record) => record.amount < 0 && !cardAccountIds.has(record.accountId) && !isCashWithdrawal(record))
    .toSorted((firstRecord, secondRecord) => rankCertainty(secondRecord) - rankCertainty(firstRecord))
  for (const outgoing of outgoingRecords) {
    const dayGapOf = (incoming) => Math.abs(countDaysBetween(outgoing.day, incoming.day))
    const [incoming] = (incomingByKey.get(getMatchKey(outgoing)) ?? [])
      .filter((candidate) => !matchedIds.has(candidate.id) && dayGapOf(candidate) <= maxMatchedDays && areTwoSidesOfOneMove(outgoing, candidate, cardAccountIds))
      .sort((firstRecord, secondRecord) => dayGapOf(firstRecord) - dayGapOf(secondRecord))
    if (!incoming) continue
    matchedIds.add(outgoing.id).add(incoming.id)
    if (cardAccountIds.has(incoming.accountId) && hasSameNote(outgoing, incoming)) cardNotes.add(outgoing.note.toLowerCase())
  }
  const paymentsMissingCardSide = outgoingRecords.filter((record) => isMarkedTransfer(record) && cardNotes.has(record.note?.toLowerCase()))
  const pairedRecords = records.filter((record) => record.isPaired)
  return new Set([...matchedIds, ...[...paymentsMissingCardSide, ...pairedRecords].map((record) => record.id)])
}

function placeByRule(rule) {
  return { class: rule.treatAs, isTransferByRule: rule.treatAs === 'transfer', ...(rule.budgetCategory ? { category: rule.budgetCategory } : {}) }
}

function getSavedPlacement(record, { rules, debts }) {
  const matchedRule = rules.find((rule) => matchesRule(rule, record))
  if (matchedRule) return placeByRule(matchedRule)
  const paidDebt = debts.find((debt) => debt.payee && matchesRule({ payee: debt.payee }, record))
  if (!paidDebt) return null
  if (record.recordType === 'income') return { class: 'transfer' }
  return { class: paidDebt.kind === 'fixed' ? 'fixed' : 'debt' }
}

function classifyByWallet(record, { cardAccountIds, ownTransferIds }) {
  if (ownTransferIds.has(record.id)) return 'transfer'
  if (isSameText(record.category, 'Refunds')) return 'spending'
  if (cardAccountIds.has(record.accountId) && record.recordType === 'income') return 'transfer'
  if (isCashWithdrawal(record)) return 'cash'
  if (isMarkedTransfer(record)) return 'unclassified'
  return record.recordType === 'income' ? 'income' : 'spending'
}

export function classifyRecords({ records, rules, debts, accounts }) {
  const cardAccountIds = listCardAccountIds(accounts)
  const savedPlacementById = new Map(records.map((record) => [record.id, getSavedPlacement(record, { rules, debts })]))
  const ownTransferIds = findOwnTransferIds(records.filter((record) => savedPlacementById.get(record.id) === null), cardAccountIds)
  return records.map((record) => ({ ...record, ...(savedPlacementById.get(record.id) ?? { class: classifyByWallet(record, { cardAccountIds, ownTransferIds }) }) }))
}

export function summarizeMonth(classifiedRecords, calendarMonth) {
  const recordsByClass = Map.groupBy(classifiedRecords.filter((record) => record.day.startsWith(calendarMonth)), (record) => record.class)
  const sumClass = (className) => sumAmounts(recordsByClass.get(className) ?? [])
  const unclassified = recordsByClass.get('unclassified') ?? []
  const income = sumClass('income')
  const cash = -sumClass('cash') || 0
  const spending = Math.round((cash - sumClass('spending')) * 100) / 100 || 0
  const fixedBills = -sumClass('fixed') || 0
  const debtPayments = -sumClass('debt') || 0
  return {
    month: calendarMonth, income, spending, cash, fixedBills, debtPayments,
    net: Math.round((income - spending - fixedBills - debtPayments) * 100) / 100,
    unclassifiedOut: -sumAmounts(unclassified.filter((record) => record.amount < 0)) || 0,
    unclassifiedIn: sumAmounts(unclassified.filter((record) => record.amount > 0)),
  }
}

export function averageMonths(monthSummaries) {
  const averageOf = (fieldName) => Math.round((monthSummaries.reduce((total, summary) => total + summary[fieldName], 0) / monthSummaries.length) * 100) / 100
  return Object.fromEntries(['income', 'spending', 'cash', 'fixedBills', 'debtPayments', 'net', 'unclassifiedOut', 'unclassifiedIn'].map((fieldName) => [fieldName, averageOf(fieldName)]))
}

function countMonthsBetween(earlierDate, laterDate) {
  const [earlierYear, earlierMonth, earlierDay] = earlierDate.split('-').map(Number)
  const [laterYear, laterMonth, laterDay] = laterDate.split('-').map(Number)
  const monthCount = (laterYear - earlierYear) * 12 + laterMonth - earlierMonth
  return Math.max(0, laterDay < earlierDay ? monthCount - 1 : monthCount)
}

export function projectBalance(debt, today) {
  let balance = debt.balance
  const monthsElapsed = Math.min(countMonthsBetween(debt.asOf, today), maxPayoffMonths)
  for (let monthIndex = 0; monthIndex < monthsElapsed && balance > 0; monthIndex += 1) {
    balance = Math.max(0, balance * (1 + (debt.ratePercent ?? 0) / 1200) - debt.payment)
  }
  return Math.round(balance * 100) / 100
}

const payoffOrders = {
  rate: (firstDebt, secondDebt) => (secondDebt.ratePercent ?? 0) - (firstDebt.ratePercent ?? 0) || firstDebt.balance - secondDebt.balance,
  balance: (firstDebt, secondDebt) => firstDebt.balance - secondDebt.balance || (secondDebt.ratePercent ?? 0) - (firstDebt.ratePercent ?? 0),
}

export const payoffOrderNames = Object.keys(payoffOrders)

function payOneMonth(openDebts, monthlyTotal) {
  let interest = 0
  let moneyLeft = monthlyTotal
  for (const debt of openDebts) {
    const debtInterest = debt.balance * ((debt.ratePercent ?? 0) / 1200)
    interest += debtInterest
    debt.balance += debtInterest
    const minimumPaid = Math.min(debt.payment, debt.balance, moneyLeft)
    debt.balance -= minimumPaid
    moneyLeft -= minimumPaid
  }
  for (const debt of openDebts) {
    const extraPaid = Math.min(debt.balance, moneyLeft)
    debt.balance -= extraPaid
    moneyLeft -= extraPaid
  }
  return interest
}

export function simulatePayoff(debts, { extra = 0, order = 'rate', startMonth }) {
  let openDebts = debts.filter((debt) => debt.balance > settledBalance).map((debt) => ({ ...debt })).sort(payoffOrders[order])
  const monthlyTotal = openDebts.reduce((total, debt) => total + debt.payment, 0) + extra
  const payoffs = []
  let interest = 0
  for (let monthIndex = 1; monthIndex <= maxPayoffMonths && openDebts.length > 0; monthIndex += 1) {
    interest += payOneMonth(openDebts, monthlyTotal)
    const settledDebts = openDebts.filter((debt) => debt.balance <= settledBalance)
    payoffs.push(...settledDebts.map((debt) => ({ name: debt.name, month: addMonths(startMonth, monthIndex) })))
    openDebts = openDebts.filter((debt) => debt.balance > settledBalance)
  }
  return { monthlyTotal, payoffs, interest: Math.round(interest * 100) / 100, neverPaidOff: openDebts.map((debt) => debt.name) }
}
