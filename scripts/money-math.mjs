const dayMs = 86_400_000
const nearLimitShare = 0.8
const maxPayoffMonths = 600
const settledBalance = 0.005

export function addDays(calendarDate, dayCount) {
  return new Date(Date.parse(`${calendarDate}T00:00:00Z`) + dayCount * dayMs).toISOString().slice(0, 10)
}

export function countDaysBetween(earlierDate, laterDate) {
  return Math.round((Date.parse(laterDate) - Date.parse(earlierDate)) / dayMs)
}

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

function sumAmounts(rows) {
  return Math.round(rows.reduce((total, row) => total + row.amount, 0) * 100) / 100
}

function isSameText(firstText, secondText) {
  return firstText.toLowerCase() === secondText.toLowerCase()
}

export function measureBudget(budget, dayRows, period, today) {
  const spent = -sumAmounts(dayRows.filter((row) =>
    row.day >= period.start && row.day <= period.end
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

function matchesRule(rule, row) {
  if (rule.payee && !(row.payee ?? '').toLowerCase().includes(rule.payee.toLowerCase())) return false
  if (rule.category && !isSameText(rule.category, row.category)) return false
  return !rule.accountId || rule.accountId === row.accountId
}

export function classifyRow(row, { rules, debts, accounts }) {
  const matchedRule = rules.find((rule) => matchesRule(rule, row))
  if (matchedRule) return matchedRule.treatAs
  const paidDebt = debts.find((debt) => debt.payee && matchesRule({ payee: debt.payee }, row))
  if (paidDebt && row.recordType === 'income') return 'transfer'
  if (paidDebt) return paidDebt.kind === 'fixed' ? 'fixed' : 'debt'
  if (isSameText(row.category, 'Refunds')) return 'spending'
  const isOnCard = accounts.some((account) => account.id === row.accountId && account.type === 'CreditCard')
  if (isOnCard && row.recordType === 'income') return 'transfer'
  if (isSameText(row.category, 'Transfer')) return 'unclassified'
  return row.recordType === 'income' ? 'income' : 'spending'
}

export function summarizeMonth(monthRows, calendarMonth, classification) {
  const rowsByClass = { income: [], spending: [], fixed: [], debt: [], transfer: [], unclassified: [] }
  for (const row of monthRows) {
    if (row.month === calendarMonth) rowsByClass[classifyRow(row, classification)].push(row)
  }
  const income = sumAmounts(rowsByClass.income)
  const spending = -sumAmounts(rowsByClass.spending) || 0
  const fixedBills = -sumAmounts(rowsByClass.fixed) || 0
  const debtPayments = -sumAmounts(rowsByClass.debt) || 0
  return {
    month: calendarMonth, income, spending, fixedBills, debtPayments,
    net: Math.round((income - spending - fixedBills - debtPayments) * 100) / 100,
    unclassifiedOut: -sumAmounts(rowsByClass.unclassified.filter((row) => row.amount < 0)) || 0,
    unclassifiedIn: sumAmounts(rowsByClass.unclassified.filter((row) => row.amount > 0)),
  }
}

export function averageMonths(monthSummaries) {
  const averageOf = (fieldName) => Math.round((monthSummaries.reduce((total, summary) => total + summary[fieldName], 0) / monthSummaries.length) * 100) / 100
  return Object.fromEntries(['income', 'spending', 'fixedBills', 'debtPayments', 'net', 'unclassifiedOut', 'unclassifiedIn'].map((fieldName) => [fieldName, averageOf(fieldName)]))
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
