import { chmod, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { addUsageExitCode, isMainModule, readProcessStandardInput, runCommandLine, unreadableStateExitCode } from './command-line.mjs'
import { getMoneyLedgerFilePath, resolveGlissaStateDirectory } from '../lib/glissa-paths.mjs'
import { readJsonFile, withJsonFileLock, writeJsonFileAtomically } from '../lib/json-file.mjs'
import { logEvent } from './log.mjs'
import { addEntry, listNameByKind, parseEntry, removeEntry, requireChoice } from './money-entries.mjs'
import { addMonths, averageMonths, classifyRecords, formatMoney, getPeriod, getWeekStart, maxMatchedDays, measureBudget, payoffOrderNames, projectBalance, simulatePayoff, summarizeMonth } from './money-math.mjs'
import { addDays } from '../lib/calendar-date.mjs'
import { getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { resolveOperatorTimeZone } from './operator-time-zone.mjs'
import { alignBudgetRecords, describeGroceries, reconcileGroceryReceipts } from './groceries.mjs'
import { addOrderMails, createEmptyOrderMail, describeOrderMail, dropMailReadByOlderParser, readOrderMails } from './order-mail.mjs'
import { getProfileDirectory } from './profile.mjs'
import { describeSimilarPurchases, describeStaples, listProductLabels } from './purchases.mjs'
import { describeRepeatingCharges } from './repeating-charges.mjs'
import { readServeState, resolveServeStateFilePath } from './serve.mjs'
import { connectToWallet, readWalletAccounts, readWalletRecords, requireSyncedWallet } from './wallet-client.mjs'

const cashFlowMonths = 6
const historyMonths = 27
const averagedMonths = 3
const dailySnapshotDays = 180
const raisedItemMemoryDays = 35
const staleAfterMs = 3 * 86_400_000
const checkWindow = { startMinutes: 8 * 60, endMinutes: 21 * 60 }
const maxListedTransfers = 15
const cashAccountTypes = new Set(['CurrentAccount', 'SavingAccount', 'Cash', 'General'])
const kindNames = Object.keys(listNameByKind).join('|')
const usageText = `Usage: money.mjs sync | report | products | plan [--extra <amount>] [--order rate|balance] | set <${kindNames}> --file <path> | remove <${kindNames}> <name>`
const insideSandboxText = 'money.mjs read nothing: run glissa script money.mjs <command> as its own Bash command, with no cd, pipe, redirect, or other command beside it except another money command, because only that form runs outside the sandbox that hides the money file.'

function createEmptyLedger() {
  return { budgets: [], debts: [], rules: [], repeats: [], accounts: [], records: [], history: { readOn: null, triedOn: null, records: [] }, snapshots: [], raised: [], lastSyncedAt: null, lastSyncedOn: null, firstFailedAt: null }
}

function createEmptyPurchaseFile() {
  return { staples: [], purchases: [], ...createEmptyOrderMail(), orderMailParserVersion: null }
}

function getPurchaseFilePath(environment) {
  return join(dirname(getMoneyLedgerFilePath(environment)), 'purchases.json')
}

function pickFields(source, emptyFields) {
  return Object.fromEntries(Object.entries(emptyFields).map(([fieldName, emptyValue]) => [fieldName, source[fieldName] ?? emptyValue]))
}

async function readSavedFile(filePath) {
  try {
    return await readJsonFile(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw error
  }
}

async function readMoneyLedger(environment) {
  const savedFile = await readSavedFile(getMoneyLedgerFilePath(environment))
  const savedLedger = Array.isArray(savedFile.records) ? savedFile : { ...savedFile, lastSyncedAt: null, lastSyncedOn: null }
  const savedPurchases = await readSavedFile(getPurchaseFilePath(environment))
  return { ...pickFields(savedLedger, createEmptyLedger()), ...dropMailReadByOlderParser(pickFields(savedPurchases, createEmptyPurchaseFile())) }
}

async function updateMoneyLedger(environment, changeLedger) {
  const ledgerFilePath = getMoneyLedgerFilePath(environment)
  await mkdir(dirname(ledgerFilePath), { recursive: true, mode: 0o700 })
  await chmod(dirname(ledgerFilePath), 0o700)
  return withJsonFileLock(ledgerFilePath, async () => {
    const updatedLedger = changeLedger(await readMoneyLedger(environment))
    await writeJsonFileAtomically(getPurchaseFilePath(environment), pickFields(updatedLedger, createEmptyPurchaseFile()))
    await writeJsonFileAtomically(ledgerFilePath, pickFields(updatedLedger, createEmptyLedger()))
    return updatedLedger
  })
}

function toLedgerRecord(record) {
  const amount = record.amount?.value
  if (typeof amount !== 'number' || !Number.isFinite(amount)) throw new Error('Wallet returned a record without an amount')
  return {
    id: record.id, day: record.recordDate.slice(0, 10), category: record.category?.name ?? 'Unknown', currency: record.amount.currencyCode, amount,
    recordType: record.recordType, payee: record.counterParty ?? null, note: record.note ?? null, accountId: record.accountId,
    isTransfer: Boolean(record.transfer), isPaired: record.transfer?.type === 'paired',
  }
}

function getMonthStart(calendarDate, monthsBack) {
  return `${addMonths(calendarDate.slice(0, 7), -monthsBack)}-01`
}

async function readLedgerRecords(callWalletTool, today, monthsBack) {
  return (await readWalletRecords(callWalletTool, { fromDate: getMonthStart(today, monthsBack), untilDate: addDays(today, 1) })).map(toLedgerRecord)
}

async function readWallet(callWalletTool, today) {
  await requireSyncedWallet(callWalletTool)
  const accountEntries = await readWalletAccounts(callWalletTool)
  const accounts = accountEntries.map((account) => ({
    id: account.id, name: account.name, type: account.accountType, currency: account.currencyCode, isArchived: account.archived === true,
    balance: account.balance?.currentBalance ?? null, newestRecordOn: account.recordStats?.recordDate?.max?.slice(0, 10) ?? null,
  }))
  return { accounts, records: await readLedgerRecords(callWalletTool, today, cashFlowMonths) }
}

function readDebtBalance(debt, accounts, today) {
  if (debt.walletAccount) {
    const linkedAccount = accounts.find((account) => account.id === debt.walletAccountId)
    if (typeof linkedAccount?.balance !== 'number') return null
    return Math.max(0, -linkedAccount.balance)
  }
  if (typeof debt.balance !== 'number') return null
  return projectBalance(debt, today)
}

function sumCash(accounts) {
  const cashAccounts = accounts.filter((account) => !account.isArchived && cashAccountTypes.has(account.type) && typeof account.balance === 'number')
  return Math.round(cashAccounts.reduce((total, account) => total + account.balance, 0) * 100) / 100
}

function addSnapshot(ledger, today) {
  const debtBalances = Object.fromEntries(ledger.debts.map((debt) => [debt.name, readDebtBalance(debt, ledger.accounts, today)]))
  const snapshots = [...ledger.snapshots.filter((snapshot) => snapshot.date !== today), { date: today, cash: sumCash(ledger.accounts), debts: debtBalances }]
  const oldestDailyDate = addDays(today, -dailySnapshotDays)
  const keptMonths = new Set()
  return snapshots.filter((snapshot) => {
    if (snapshot.date >= oldestDailyDate) return true
    const isFirstOfItsMonth = !keptMonths.has(snapshot.date.slice(0, 7))
    keptMonths.add(snapshot.date.slice(0, 7))
    return isFirstOfItsMonth
  })
}

function prepareBudgetRecords(ledger, readOn, today, classifiedRecords = classifyRecords(ledger)) {
  const reconciliation = reconcileGroceryReceipts(ledger, classifiedRecords, readOn)
  return { reconciliation, ...alignBudgetRecords(ledger, classifiedRecords, today, reconciliation) }
}

function measureCurrentBudgets(ledger, today, classifiedRecords) {
  const { alignedRecords } = prepareBudgetRecords(ledger, ledger.lastSyncedOn ?? today, today, classifiedRecords)
  return ledger.budgets.map((budget) => measureBudget(budget, alignedRecords, getPeriod(budget.period, today), today))
}

function listCurrentBudgetKeys(ledger, today, classifiedRecords) {
  return measureCurrentBudgets(ledger, today, classifiedRecords)
    .filter((budget) => budget.level !== 'quiet')
    .map((budget) => `budget ${budget.level}: ${budget.name} from ${budget.period.start}`)
}

function listCurrentItemKeys(ledger, today) {
  const classifiedRecords = classifyRecords(ledger)
  const budgetKeys = listCurrentBudgetKeys(ledger, today, classifiedRecords)
  const unlinkedKeys = listUnlinkedNames(ledger, classifiedRecords).map((unlinkedName) => `unlinked: ${unlinkedName}`)
  return [`weekly: ${getWeekStart(today)}`, `monthly: ${today.slice(0, 7)}`, ...budgetKeys, ...unlinkedKeys]
}

function refreshOpenBudgetAlerts(ledger, today, now) {
  const raisedByKey = new Map(ledger.raised.map((item) => [item.key, item]))
  const currentBudgetKeys = listCurrentBudgetKeys(ledger, today, classifyRecords(ledger))
  const currentBudgetSet = new Set(currentBudgetKeys)
  const updatedBudgets = currentBudgetKeys.map((key) => ({ raisedAt: now.toISOString(), ...raisedByKey.get(key), key, isCurrent: true, lastCurrentOn: today }))
  const otherRaised = ledger.raised.filter((item) => !currentBudgetSet.has(item.key))
  return [...otherRaised, ...updatedBudgets]
}

function listUnlinkedNames(ledger, classifiedRecords) {
  const seenCategories = new Set(classifiedRecords.map((record) => record.category.toLowerCase()))
  const openAccountIds = new Set(ledger.accounts.filter((account) => !account.isArchived).map((account) => account.id))
  const namesOfUnseenCategories = ledger.budgets.flatMap((budget) =>
    budget.categories.filter((category) => !seenCategories.has(category.toLowerCase())).map((category) => `budget ${budget.name} category ${category}`)
  )
  const linkedEntries = [...ledger.debts.map((debt) => ({ label: `debt ${debt.name}`, accountId: debt.walletAccountId })), ...ledger.rules.map((rule) => ({ label: `rule ${rule.name}`, accountId: rule.accountId }))]
  return [...namesOfUnseenCategories, ...linkedEntries.filter(({ accountId }) => accountId && !openAccountIds.has(accountId)).map(({ label }) => `${label} account`)]
}

function raiseItems(ledger, today, now) {
  const raisedByKey = new Map(ledger.raised.map((item) => [item.key, item]))
  const currentItems = listCurrentItemKeys(ledger, today).map((key) => ({ raisedAt: now.toISOString(), ...raisedByKey.get(key), key, isCurrent: true, lastCurrentOn: today }))
  const currentKeys = new Set(currentItems.map((item) => item.key))
  const activeFailures = ledger.firstFailedAt
    ? ledger.raised.filter((item) => item.isCurrent && !currentKeys.has(item.key) && (item.isSyncFailure === true || /^(stale|token refused):/.test(item.key)))
    : []
  const keptKeys = new Set([...currentKeys, ...activeFailures.map(({ key }) => key)])
  const pastItems = ledger.raised
    .filter((item) => !keptKeys.has(item.key) && item.lastCurrentOn >= addDays(today, -raisedItemMemoryDays))
    .map((item) => ({ ...item, isCurrent: false }))
  return [...currentItems, ...activeFailures, ...pastItems]
}

function getToday(environment, now) {
  return getLocalDateAndMinutes(now, resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })).calendarDate
}

export async function syncMoney({ environment = process.env, now = new Date(), openWallet = connectToWallet } = {}) {
  const today = getToday(environment, now)
  const callWalletTool = await openWallet()
  const wallet = await readWallet(callWalletTool, today)
  const syncedLedger = await updateMoneyLedger(environment, (ledger) => {
    const updatedLedger = { ...ledger, ...wallet, lastSyncedAt: now.toISOString(), lastSyncedOn: today, firstFailedAt: null }
    return { ...updatedLedger, snapshots: addSnapshot(updatedLedger, today), raised: raiseItems(updatedLedger, today, now) }
  })
  const { readOn, triedOn } = syncedLedger.history
  if (triedOn === today || readOn?.slice(0, 7) === today.slice(0, 7)) return syncedLedger
  return syncHistory({ environment, callWalletTool, today })
}

async function syncHistory({ environment, callWalletTool, today }) {
  let readHistory = { triedOn: today }
  try {
    readHistory = { triedOn: today, readOn: today, records: await readLedgerRecords(callWalletTool, today, historyMonths) }
  } catch (error) {
    logEvent('money', 'history_failed', { reason: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? 'unknown') })
  }
  return updateMoneyLedger(environment, (ledger) => ({ ...ledger, history: { ...ledger.history, ...readHistory } }))
}

async function syncOrderMail({ environment, now }) {
  const timeZone = resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })
  const today = getToday(environment, now)
  const orderMailRead = await readOrderMails({ environment, ledger: await readMoneyLedger(environment), today, timeZone })
  let hasNewOrderMail = false
  const ledger = await updateMoneyLedger(environment, (savedLedger) => {
    const previousOrderCount = savedLedger.orderMails.length
    const updatedLedger = addOrderMails(savedLedger, orderMailRead)
    hasNewOrderMail = updatedLedger.orderMails.length > previousOrderCount
    return updatedLedger
  })
  return { ledger, hasNewOrderMail }
}

function recordSyncFailure(environment, now, error) {
  return updateMoneyLedger(environment, (ledger) => {
    const firstFailedAt = ledger.firstFailedAt ?? now.toISOString()
    const unreadSince = ledger.lastSyncedAt ?? firstFailedAt
    const isTokenRefused = error?.status === 401 || error?.status === 403
    const staleKey = `${isTokenRefused ? 'token refused' : 'stale'}: Wallet unread since ${unreadSince.slice(0, 10)}`
    const isAlreadyRaised = ledger.raised.some((item) => item.key === staleKey)
    if (isAlreadyRaised || (!isTokenRefused && now.getTime() - Date.parse(unreadSince) < staleAfterMs)) return { ...ledger, firstFailedAt }
    return { ...ledger, firstFailedAt, raised: [...ledger.raised, { key: staleKey, raisedAt: now.toISOString(), isCurrent: true, isSyncFailure: true }] }
  })
}

async function listPendingItems(ledger, environment) {
  const serveState = await readServeState(resolveServeStateFilePath(resolveGlissaStateDirectory(environment)))
  const lastDeliveredMs = Date.parse(serveState.lastDispatchAt.money ?? '') || 0
  return ledger.raised.filter((item) => item.isCurrent && Date.parse(item.raisedAt) > lastDeliveredMs)
}

export async function isMoneyMessageDue({ environment = process.env, now = new Date(), openWallet = connectToWallet } = {}) {
  const timeZone = resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })
  const { calendarDate: today, minutesAfterMidnight } = getLocalDateAndMinutes(now, timeZone)
  if (minutesAfterMidnight < checkWindow.startMinutes || minutesAfterMidnight >= checkWindow.endMinutes) return false
  let { ledger, hasNewOrderMail } = await syncOrderMail({ environment, now })
  if (ledger.lastSyncedOn !== today) {
    try {
      ledger = await syncMoney({ environment, now, openWallet })
      hasNewOrderMail = false
    } catch (error) {
      logEvent('money', 'sync_failed', { reason: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? 'unknown') })
      ledger = await recordSyncFailure(environment, now, error)
    }
  }
  if (hasNewOrderMail && ledger.lastSyncedOn) {
    ledger = await updateMoneyLedger(environment, (savedLedger) => ({
      ...savedLedger,
      raised: savedLedger.lastSyncedOn === today ? raiseItems(savedLedger, today, now) : refreshOpenBudgetAlerts(savedLedger, today, now),
    }))
  }
  return (await listPendingItems(ledger, environment)).length > 0
}

function describeCashFlow(label, summary) {
  return `${label}: income ${formatMoney(summary.income)}, spending ${formatMoney(summary.spending)} with ${formatMoney(summary.cash)} of it cash withdrawn, fixed bills ${formatMoney(summary.fixedBills)}, debt payments ${formatMoney(summary.debtPayments)}, net ${formatMoney(summary.net)}; not counted, unclassified transfers out ${formatMoney(summary.unclassifiedOut)}, in ${formatMoney(summary.unclassifiedIn)}`
}

function formatPendingBudgetNote(budget, period, pendingRecords) {
  const matchedPending = pendingRecords.filter((row) =>
    row.day >= period.start && row.day <= period.end && budget.categories.some((category) => category.toLowerCase() === row.category.toLowerCase())
  )
  if (matchedPending.length === 0) return ''
  const pendingTotal = Math.round(matchedPending.reduce((sum, row) => sum - row.amount, 0) * 100) / 100
  return ` (includes ${formatMoney(pendingTotal)} in ${matchedPending.length} ${matchedPending.length === 1 ? 'receipt' : 'receipts'} not in Wallet yet)`
}

function describeBudgets(ledger, today, alignedRecords, pendingRecords) {
  if (ledger.budgets.length === 0) return ['No budget is set.']
  if (!ledger.lastSyncedOn) return ['Not measured, because Wallet records are not read yet.']
  return ledger.budgets.flatMap((budget) => {
    const currentPeriod = getPeriod(budget.period, today)
    const previousPeriod = getPeriod(budget.period, addDays(currentPeriod.start, -1))
    return [currentPeriod, previousPeriod].map((period) => {
      const measured = measureBudget(budget, alignedRecords, period, today)
      const pendingNote = formatPendingBudgetNote(budget, period, pendingRecords)
      return `${budget.name} ${period.start} to ${period.end}: spent ${formatMoney(measured.spent)} of ${formatMoney(measured.limit)}, left ${formatMoney(measured.left)}${period === currentPeriod ? `, ${measured.daysLeft} days after ${today}, ${measured.level}` : ''}${pendingNote}`
    })
  })
}

function listCashFlow(ledger, today, classifiedRecords) {
  const oldestMonth = ledger.records.reduce((oldestDay, record) => (record.day < oldestDay ? record.day : oldestDay), today).slice(0, 7)
  const fullMonths = Array.from({ length: cashFlowMonths }, (_, monthIndex) => addMonths(today.slice(0, 7), monthIndex - cashFlowMonths)).filter((month) => month >= oldestMonth)
  const summaries = fullMonths.map((month) => summarizeMonth(classifiedRecords, month))
  if (summaries.length === 0) return ['No full month is read yet.']
  const recentSummaries = summaries.slice(-averagedMonths)
  return [...summaries.map((summary) => describeCashFlow(summary.month, summary)), describeCashFlow(`Average of last ${recentSummaries.length} full months`, averageMonths(recentSummaries))]
}

function listTransfersToPlace(ledger, today, classifiedRecords) {
  const accountNameById = new Map(ledger.accounts.map((account) => [account.id, account.name]))
  const oldestDay = `${addMonths(today.slice(0, 7), -1)}-01`
  const newestSettledDay = addDays(today, -maxMatchedDays)
  const unplaced = classifiedRecords.filter((record) => record.class === 'unclassified' && record.day >= oldestDay)
  const transfers = unplaced.filter((record) => record.day < newestSettledDay).sort((firstRecord, secondRecord) => secondRecord.day.localeCompare(firstRecord.day))
  const sumWhere = (isIncluded) => formatMoney(Math.abs(transfers.filter(isIncluded).reduce((total, record) => total + record.amount, 0)))
  const waitingCount = unplaced.length - transfers.length
  return [
    ...(transfers.length > 0 ? [`${transfers.length} to place: out ${sumWhere((record) => record.amount < 0)}, in ${sumWhere((record) => record.amount > 0)}`] : []),
    ...transfers.slice(0, maxListedTransfers).map((record) => `${record.day}: ${formatMoney(record.amount)}, ${accountNameById.get(record.accountId) ?? 'unknown account'}`),
    ...(transfers.length > maxListedTransfers ? [`${transfers.length - maxListedTransfers} more not listed`] : []),
    ...(waitingCount > 0 ? [`${waitingCount} newer than ${maxMatchedDays} days, may still match`] : []),
  ]
}

function describeDebt(debt, ledger, today) {
  const balance = readDebtBalance(debt, ledger.accounts, today)
  const comparedSnapshot = ledger.snapshots.filter((snapshot) => snapshot.date <= addDays(today, -28)).at(-1)
  const earlierBalance = comparedSnapshot?.debts[debt.name]
  const source = debt.walletAccount ? 'from Wallet' : `projected from ${formatMoney(debt.balance ?? 0)} on ${debt.asOf}${debt.isEstimated ? ', an estimate' : ''}`
  const parts = [
    `${debt.name} (${debt.kind}): ${balance === null ? 'balance missing' : `${formatMoney(balance)} ${source}`}`,
    `payment ${formatMoney(debt.payment)} a month`,
    debt.ratePercent === undefined ? 'rate missing' : `${debt.ratePercent}% a year`,
  ]
  if (balance !== null && typeof earlierBalance === 'number') parts.push(`change since ${comparedSnapshot.date} ${formatMoney(balance - earlierBalance)}`)
  return parts.join(', ')
}

function describePayoff(ledger, today, { extra, order }) {
  const payoffDebts = ledger.debts.filter((debt) => debt.kind === 'payoff').map((debt) => ({ ...debt, balance: readDebtBalance(debt, ledger.accounts, today) }))
  const debtsWithoutBalance = payoffDebts.filter((debt) => debt.balance === null).map((debt) => debt.name)
  const debtsWithoutRate = payoffDebts.filter((debt) => debt.ratePercent === undefined).map((debt) => debt.name)
  const plan = simulatePayoff(payoffDebts.filter((debt) => debt.balance !== null), { extra, order, startMonth: today.slice(0, 7) })
  const lines = [
    `Payoff plan, ${order === 'rate' ? 'highest rate' : 'smallest balance'} first, ${formatMoney(plan.monthlyTotal)} a month including ${formatMoney(extra)} extra, assuming no new charges:`,
    ...plan.payoffs.map(({ name, month }) => `${name} paid off ${month}`),
    `Interest until paid off: ${formatMoney(plan.interest)}`,
  ]
  if (plan.neverPaidOff.length > 0) lines.push(`Not paid off at this rate: ${plan.neverPaidOff.join(', ')}, so the interest figure covers 50 years`)
  if (debtsWithoutBalance.length > 0) lines.push(`Left out, balance missing: ${debtsWithoutBalance.join(', ')}`)
  if (debtsWithoutRate.length > 0) lines.push(`Counted at 0% because the rate is missing: ${debtsWithoutRate.join(', ')}`)
  return lines
}

function describeAccounts(ledger) {
  const openAccounts = ledger.accounts.filter((account) => !account.isArchived)
  const currencies = new Set(ledger.records.map((record) => record.currency))
  const lines = openAccounts.map((account) => `${account.name}: ${account.balance === null ? 'no balance' : formatMoney(account.balance)}, newest record ${account.newestRecordOn ?? 'none'}`)
  if (currencies.size > 1) lines.push(`Totals mix currencies: ${[...currencies].join(', ')}`)
  return lines
}

function describeRules(ledger) {
  return ledger.rules.map((rule) => [
    `${rule.name}: ${[rule.payee, rule.note, rule.category, rule.account].filter(Boolean).join(' / ')} counts as ${rule.treatAs}`,
    rule.budgetCategory && ` under ${rule.budgetCategory}`,
    rule.store && `, paying for ${rule.store} orders`,
  ].filter(Boolean).join(''))
}

function listRepeatingCharges(ledger, readOn) {
  if (!ledger.lastSyncedOn) return []
  const recentStart = getMonthStart(ledger.lastSyncedOn, cashFlowMonths)
  const records = [...ledger.history.records.filter(({ day }) => day < recentStart), ...ledger.records]
  const repeatLines = describeRepeatingCharges({ ...ledger, records }, readOn)
  return [...(repeatLines.length > 0 ? repeatLines : ['No charge repeats yet.']), `Charges older than ${recentStart} last read: ${ledger.history.readOn ?? 'never, so no yearly charge is listed'}`]
}

async function createReport(ledger, environment, today) {
  const pendingItems = await listPendingItems(ledger, environment)
  const readOn = ledger.lastSyncedOn ?? today
  const classifiedRecords = classifyRecords(ledger)
  const { reconciliation, alignedRecords, pendingRecords } = prepareBudgetRecords(ledger, readOn, today, classifiedRecords)
  const groceryLines = describeGroceries(ledger, alignedRecords, pendingRecords, readOn, reconciliation)
  const sections = [
    ['Due now', pendingItems.map((item) => item.key)],
    [`Budgets as of ${readOn}`, describeBudgets(ledger, readOn, alignedRecords, pendingRecords)],
    ['Cash flow per full month', listCashFlow(ledger, readOn, classifiedRecords)],
    ['Transfers to place, last month and this month', listTransfersToPlace(ledger, readOn, classifiedRecords)],
    ['Debts', ledger.debts.map((debt) => describeDebt(debt, ledger, today))],
    ['Payoff', describePayoff(ledger, today, { extra: 0, order: 'rate' })],
    ['Repeating charges', listRepeatingCharges(ledger, readOn)],
    ...(groceryLines.length > 0 ? [['Groceries', groceryLines]] : []),
    ['Staples', [...describeStaples(ledger, today, classifiedRecords), ...describeOrderMail(ledger)]],
    ['Accounts', describeAccounts(ledger)],
    ['Rules', describeRules(ledger)],
  ]
  return [`Today ${today}. Wallet last read ${ledger.lastSyncedAt ?? 'never'}.`, ...sections.flatMap(([title, lines]) => ['', title, ...(lines.length > 0 ? lines : ['none'])])].join('\n')
}

function parsePlanOptions(planArguments) {
  const { values } = parseArgs({ args: planArguments, options: { extra: { type: 'string', default: '0' }, order: { type: 'string', default: 'rate' } } })
  if (!/^\d+(\.\d{1,2})?$/.test(values.extra)) throw new Error('--extra must be an amount such as 300')
  requireChoice(values, 'order', payoffOrderNames)
  return { extra: Number(values.extra), order: values.order }
}

const runByCommandName = {
  async sync({ environment, now, openWallet }) {
    await syncOrderMail({ environment, now })
    const ledger = await syncMoney({ environment, now, openWallet })
    return `Read ${ledger.accounts.length} accounts from Wallet.`
  },
  async products({ environment }) {
    return JSON.stringify(listProductLabels(await readMoneyLedger(environment)))
  },
  async report({ environment, today }) {
    return createReport(await readMoneyLedger(environment), environment, today)
  },
  async plan({ environment, today, restArguments }) {
    const planOptions = parsePlanOptions(restArguments)
    return describePayoff(await readMoneyLedger(environment), today, planOptions).join('\n')
  },
  async set({ environment, today, restArguments: [kind, flagName, inputFilePath], readStandardInput }) {
    if (!Object.hasOwn(listNameByKind, kind ?? '')) return null
    const readInputText = { '--stdin': readStandardInput, '--file': () => readFile(inputFilePath, 'utf8') }[flagName]
    if (!readInputText || (flagName === '--file' && !inputFilePath)) return null
    const input = parseEntry({ kind, inputText: await readInputText(), today })
    const ledger = await updateMoneyLedger(environment, (savedLedger) => addEntry(savedLedger, { kind, input, today }))
    return `Saved the ${kind} ${input.name}.${kind === 'purchase' ? describeSimilarPurchases(ledger, input) : ''}`
  },
  async remove({ environment, restArguments: [kind, name] }) {
    if (!Object.hasOwn(listNameByKind, kind ?? '') || !name) return null
    await updateMoneyLedger(environment, (savedLedger) => removeEntry(savedLedger, { kind, name }))
    return `Removed the ${kind}.`
  },
}

export async function runMoneyCommand(commandArguments, { environment = process.env, now = new Date(), openWallet = connectToWallet, readStandardInput = readProcessStandardInput, writeOutput = console.log } = {}) {
  if (environment.SANDBOX_RUNTIME === '1') {
    writeOutput(insideSandboxText)
    return unreadableStateExitCode
  }
  const [commandName, ...restArguments] = commandArguments
  const outputText = Object.hasOwn(runByCommandName, commandName ?? '')
    ? await runByCommandName[commandName]({ environment, now, today: getToday(environment, now), openWallet, restArguments, readStandardInput })
    : null
  writeOutput(outputText ?? usageText)
  return outputText === null ? addUsageExitCode : 0
}

if (isMainModule(import.meta.url)) await runCommandLine(runMoneyCommand)
