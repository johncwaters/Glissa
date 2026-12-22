import { chmod, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { addUsageExitCode, isMainModule, readProcessStandardInput, runCommandLine } from './command-line.mjs'
import { getMoneyLedgerFilePath, resolveGlissaStateDirectory } from '../lib/glissa-paths.mjs'
import { isPlainObject } from '../lib/object-fields.mjs'
import { readJsonFile, withJsonFileLock, writeJsonFileAtomically } from '../lib/json-file.mjs'
import { logEvent } from './log.mjs'
import { addMonths, averageMonths, classifyRecords, formatMoney, getPeriod, getWeekStart, maxMatchedDays, measureBudget, payoffOrderNames, projectBalance, simulatePayoff, summarizeMonth } from './money-math.mjs'
import { addDays, isCalendarDate } from '../lib/calendar-date.mjs'
import { getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { resolveOperatorTimeZone } from './operator-time-zone.mjs'
import { addOrderMails, createEmptyOrderMail, describeOrderMail, dropMailReadByOlderParser, isOrderMailDue, readOrderMails } from './order-mail.mjs'
import { getProfileDirectory } from './profile.mjs'
import { describeSimilarPurchases, describeStaples, getPurchaseName, toMatchText } from './purchases.mjs'
import { readServeState, resolveServeStateFilePath } from './serve.mjs'
import { connectToWallet, readWalletAccounts, readWalletRecords, requireSyncedWallet } from './wallet-client.mjs'

const cashFlowMonths = 6
const averagedMonths = 3
const dailySnapshotDays = 180
const raisedItemMemoryDays = 35
const staleAfterMs = 3 * 86_400_000
const checkWindow = { startMinutes: 8 * 60, endMinutes: 21 * 60 }
const maxNameLength = 60
const maxListedTransfers = 15
const minMatchWordLength = 3
const maxReceiptItems = 100
const maxItemQuantity = 999
const cashAccountTypes = new Set(['CurrentAccount', 'SavingAccount', 'Cash', 'General'])
const listNameByKind = { budget: 'budgets', debt: 'debts', rule: 'rules', staple: 'staples', purchase: 'purchases' }
const usageText = 'Usage: money.mjs sync | report | plan [--extra <amount>] [--order rate|balance] | set <budget|debt|rule|staple|purchase> --stdin | remove <budget|debt|rule|staple|purchase> <name>'

function createEmptyLedger() {
  return { budgets: [], debts: [], rules: [], accounts: [], records: [], snapshots: [], raised: [], lastSyncedAt: null, lastSyncedOn: null, firstFailedAt: null }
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

async function readWallet({ callWalletTool, today }) {
  const thisMonth = today.slice(0, 7)
  const untilDate = addDays(today, 1)
  await requireSyncedWallet(callWalletTool)
  const accountEntries = await readWalletAccounts(callWalletTool)
  const accounts = accountEntries.map((account) => ({
    id: account.id, name: account.name, type: account.accountType, currency: account.currencyCode, isArchived: account.archived === true,
    balance: account.balance?.currentBalance ?? null, newestRecordOn: account.recordStats?.recordDate?.max?.slice(0, 10) ?? null,
  }))
  const walletRecords = await readWalletRecords(callWalletTool, { fromDate: `${addMonths(thisMonth, -cashFlowMonths)}-01`, untilDate })
  return { accounts, records: walletRecords.map(toLedgerRecord) }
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

function measureCurrentBudgets(ledger, today) {
  return ledger.budgets.map((budget) => measureBudget(budget, ledger.records, getPeriod(budget.period, today), today))
}

function listCurrentItemKeys(ledger, today) {
  const budgetKeys = measureCurrentBudgets(ledger, today)
    .filter((budget) => budget.level !== 'quiet')
    .map((budget) => `budget ${budget.level}: ${budget.name} from ${budget.period.start}`)
  const unlinkedKeys = listUnlinkedNames(ledger).map((unlinkedName) => `unlinked: ${unlinkedName}`)
  return [`weekly: ${getWeekStart(today)}`, `monthly: ${today.slice(0, 7)}`, ...budgetKeys, ...unlinkedKeys]
}

function listUnlinkedNames(ledger) {
  const seenCategories = new Set(ledger.records.map((record) => record.category.toLowerCase()))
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
  const pastItems = ledger.raised
    .filter((item) => !currentKeys.has(item.key) && item.lastCurrentOn >= addDays(today, -raisedItemMemoryDays))
    .map((item) => ({ ...item, isCurrent: false }))
  return [...currentItems, ...pastItems]
}

function getToday(environment, now) {
  return getLocalDateAndMinutes(now, resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })).calendarDate
}

export async function syncMoney({ environment = process.env, now = new Date(), openWallet = connectToWallet } = {}) {
  const today = getToday(environment, now)
  const wallet = await readWallet({ callWalletTool: await openWallet(), today })
  return updateMoneyLedger(environment, (ledger) => {
    const syncedLedger = { ...ledger, ...wallet, lastSyncedAt: now.toISOString(), lastSyncedOn: today, firstFailedAt: null }
    return { ...syncedLedger, snapshots: addSnapshot(syncedLedger, today), raised: raiseItems(syncedLedger, today, now) }
  })
}

async function syncOrderMail({ environment, now }) {
  const timeZone = resolveOperatorTimeZone({ profileDirectory: getProfileDirectory(environment), now })
  const orderMailRead = await readOrderMails({ environment, ledger: await readMoneyLedger(environment), today: getToday(environment, now), timeZone })
  return updateMoneyLedger(environment, (ledger) => addOrderMails(ledger, orderMailRead))
}

function recordSyncFailure(environment, now, error) {
  return updateMoneyLedger(environment, (ledger) => {
    const firstFailedAt = ledger.firstFailedAt ?? now.toISOString()
    const unreadSince = ledger.lastSyncedAt ?? firstFailedAt
    const isTokenRefused = error?.status === 401 || error?.status === 403
    const staleKey = `${isTokenRefused ? 'token refused' : 'stale'}: Wallet unread since ${unreadSince.slice(0, 10)}`
    const isAlreadyRaised = ledger.raised.some((item) => item.key === staleKey)
    if (isAlreadyRaised || (!isTokenRefused && now.getTime() - Date.parse(unreadSince) < staleAfterMs)) return { ...ledger, firstFailedAt }
    return { ...ledger, firstFailedAt, raised: [...ledger.raised, { key: staleKey, raisedAt: now.toISOString(), isCurrent: true }] }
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
  let ledger = await readMoneyLedger(environment)
  if (ledger.lastSyncedOn !== today) {
    try {
      ledger = await syncMoney({ environment, now, openWallet })
    } catch (error) {
      logEvent('money', 'sync_failed', { reason: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? 'unknown') })
      ledger = await recordSyncFailure(environment, now, error)
    }
  }
  if (isOrderMailDue(ledger, today)) ledger = await syncOrderMail({ environment, now })
  return (await listPendingItems(ledger, environment)).length > 0
}

function requireText(entry, fieldName) {
  const text = entry[fieldName]
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > maxNameLength || /[\r\n]/.test(text)) throw new Error(`${fieldName} must be one line of 1 to ${maxNameLength} characters`)
}

function requireAmount(entry, fieldName) {
  if (typeof entry[fieldName] !== 'number' || !Number.isFinite(entry[fieldName]) || entry[fieldName] < 0) throw new Error(`${fieldName} must be a number of 0 or more`)
}

function requireChoice(entry, fieldName, choices) {
  if (!choices.includes(entry[fieldName])) throw new Error(`${fieldName} must be one of ${choices.join(', ')}`)
}

function requireOptional(entry, fieldNames, requireField) {
  for (const fieldName of fieldNames) {
    if (entry[fieldName] !== undefined) requireField(entry, fieldName)
  }
}

const validateByKind = {
  budget(budget) {
    requireAmount(budget, 'amount')
    requireChoice(budget, 'period', ['week', 'month'])
    if (!Array.isArray(budget.categories) || budget.categories.length === 0) throw new Error('categories must list at least one Wallet category')
    budget.categories.forEach((category) => requireText({ category }, 'category'))
  },
  debt(debt) {
    requireChoice(debt, 'kind', ['payoff', 'fixed'])
    requireAmount(debt, 'payment')
    requireOptional(debt, ['ratePercent', 'balance'], requireAmount)
    requireOptional(debt, ['payee', 'walletAccount'], requireText)
    if (debt.isEstimated !== undefined && typeof debt.isEstimated !== 'boolean') throw new Error('isEstimated must be true or false')
    if (debt.balance !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(debt.asOf ?? '')) throw new Error('a stated balance needs asOf as YYYY-MM-DD')
  },
  rule(rule) {
    requireChoice(rule, 'treatAs', ['transfer', 'spending', 'fixed', 'debt', 'income'])
    requireOptional(rule, ['payee', 'note', 'category', 'account'], requireText)
    if (!rule.payee && !rule.note && !rule.category && !rule.account) throw new Error('a rule needs a payee, note, category, or account')
  },
  staple(staple) {
    if (!Array.isArray(staple.words) || staple.words.length === 0) throw new Error('words must list at least one wording a product name carries')
    for (const word of staple.words) {
      requireText({ word }, 'word')
      if (toMatchText(word).trim().length < minMatchWordLength) throw new Error(`each of words needs ${minMatchWordLength} letters or more`)
    }
  },
  purchase(purchase, today) {
    requireText(purchase, 'store')
    requireAmount(purchase, 'total')
    if (!isCalendarDate(purchase.day) || purchase.day > today) throw new Error('day must be YYYY-MM-DD, today or earlier')
    if (!Array.isArray(purchase.items) || purchase.items.length === 0 || purchase.items.length > maxReceiptItems) throw new Error(`items must list 1 to ${maxReceiptItems} items`)
    for (const item of purchase.items) {
      if (!isPlainObject(item) || Object.keys(item).some((fieldName) => !['name', 'quantity', 'price'].includes(fieldName))) throw new Error('each item has a name, a quantity, and a price when it is known')
      requireText(item, 'name')
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > maxItemQuantity) throw new Error(`quantity must be a whole number from 1 to ${maxItemQuantity}`)
      requireOptional(item, ['price'], requireAmount)
    }
  },
}
const fieldNamesByKind = {
  budget: ['name', 'amount', 'period', 'categories'],
  debt: ['name', 'kind', 'payment', 'ratePercent', 'balance', 'asOf', 'isEstimated', 'payee', 'walletAccount'],
  rule: ['name', 'treatAs', 'payee', 'note', 'category', 'account'],
  staple: ['name', 'words'],
  purchase: ['store', 'day', 'total', 'items'],
}

function removeNamedEntry(entries, name) {
  return entries.filter((entry) => entry.name.toLowerCase() !== name.toLowerCase())
}

function linkAccount(kind, input, accounts) {
  const nameFieldName = { debt: 'walletAccount', rule: 'account' }[kind]
  const idFieldName = { debt: 'walletAccountId', rule: 'accountId' }[kind]
  const accountName = input[nameFieldName]
  if (nameFieldName === undefined || accountName === undefined) return {}
  if (accountName === null) return { [idFieldName]: null }
  const matchedAccounts = accounts.filter((account) => !account.isArchived && account.name.toLowerCase() === String(accountName).toLowerCase())
  if (matchedAccounts.length !== 1) throw new Error(`${matchedAccounts.length} open Wallet accounts are named ${accountName}; run sync first, then use one name from the report's Accounts`)
  return { [idFieldName]: matchedAccounts[0].id }
}

async function setEntry({ kind, inputText, environment, today }) {
  const input = JSON.parse(inputText)
  if (!isPlainObject(input)) throw new Error('Standard input must be one JSON object')
  const unknownFieldNames = Object.keys(input).filter((fieldName) => !fieldNamesByKind[kind].includes(fieldName))
  if (unknownFieldNames.length > 0) throw new Error(`Unknown ${kind} fields: ${unknownFieldNames.join(', ')}`)
  if (kind === 'purchase') {
    validateByKind.purchase(input, today)
    input.name = getPurchaseName(input)
  }
  requireText(input, 'name')
  if (kind === 'debt' && typeof input.balance === 'number') input.asOf ??= today
  const listName = listNameByKind[kind]
  const updatedLedger = await updateMoneyLedger(environment, (ledger) => {
    const savedEntry = ledger[listName].find((entry) => entry.name.toLowerCase() === input.name.toLowerCase())
    const mergedEntry = Object.fromEntries(Object.entries({ ...savedEntry, ...input, ...linkAccount(kind, input, ledger.accounts) }).filter(([, value]) => value !== null))
    validateByKind[kind](mergedEntry, today)
    return { ...ledger, [listName]: [...removeNamedEntry(ledger[listName], input.name), mergedEntry] }
  })
  return `Saved the ${kind} ${input.name}.${kind === 'purchase' ? describeSimilarPurchases(updatedLedger, input) : ''}`
}

async function removeEntry({ kind, name, environment }) {
  const listName = listNameByKind[kind]
  await updateMoneyLedger(environment, (ledger) => {
    const remainingEntries = removeNamedEntry(ledger[listName], name)
    if (remainingEntries.length === ledger[listName].length) throw new Error(`No ${kind} is named ${name}`)
    return { ...ledger, [listName]: remainingEntries }
  })
}

function describeCashFlow(label, summary) {
  return `${label}: income ${formatMoney(summary.income)}, spending ${formatMoney(summary.spending)} with ${formatMoney(summary.cash)} of it cash withdrawn, fixed bills ${formatMoney(summary.fixedBills)}, debt payments ${formatMoney(summary.debtPayments)}, net ${formatMoney(summary.net)}; not counted, unclassified transfers out ${formatMoney(summary.unclassifiedOut)}, in ${formatMoney(summary.unclassifiedIn)}`
}

function describeBudgets(ledger, today) {
  if (ledger.budgets.length === 0) return ['No budget is set.']
  if (!ledger.lastSyncedOn) return ['Not measured, because Wallet records are not read yet.']
  return ledger.budgets.flatMap((budget) => {
    const currentPeriod = getPeriod(budget.period, today)
    const previousPeriod = getPeriod(budget.period, addDays(currentPeriod.start, -1))
    return [currentPeriod, previousPeriod].map((period) => {
      const measured = measureBudget(budget, ledger.records, period, today)
      return `${budget.name} ${period.start} to ${period.end}: spent ${formatMoney(measured.spent)} of ${formatMoney(measured.limit)}, left ${formatMoney(measured.left)}${period === currentPeriod ? `, ${measured.daysLeft} days after ${today}, ${measured.level}` : ''}`
    })
  })
}

function listCashFlow(ledger, today) {
  const oldestMonth = ledger.records.reduce((oldestDay, record) => (record.day < oldestDay ? record.day : oldestDay), today).slice(0, 7)
  const fullMonths = Array.from({ length: cashFlowMonths }, (_, monthIndex) => addMonths(today.slice(0, 7), monthIndex - cashFlowMonths)).filter((month) => month >= oldestMonth)
  const classifiedRecords = classifyRecords(ledger)
  const summaries = fullMonths.map((month) => summarizeMonth(classifiedRecords, month))
  if (summaries.length === 0) return ['No full month is read yet.']
  const recentSummaries = summaries.slice(-averagedMonths)
  return [...summaries.map((summary) => describeCashFlow(summary.month, summary)), describeCashFlow(`Average of last ${recentSummaries.length} full months`, averageMonths(recentSummaries))]
}

function listTransfersToPlace(ledger, today) {
  const accountNameById = new Map(ledger.accounts.map((account) => [account.id, account.name]))
  const oldestDay = `${addMonths(today.slice(0, 7), -1)}-01`
  const newestSettledDay = addDays(today, -maxMatchedDays)
  const unplaced = classifyRecords(ledger).filter((record) => record.class === 'unclassified' && record.day >= oldestDay)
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
  return ledger.rules.map((rule) => `${rule.name}: ${[rule.payee, rule.note, rule.category, rule.account].filter(Boolean).join(' / ')} counts as ${rule.treatAs}`)
}

async function createReport(ledger, environment, today) {
  const pendingItems = await listPendingItems(ledger, environment)
  const readOn = ledger.lastSyncedOn ?? today
  const sections = [
    ['Due now', pendingItems.map((item) => item.key)],
    [`Budgets as of ${readOn}`, describeBudgets(ledger, readOn)],
    ['Cash flow per full month', listCashFlow(ledger, readOn)],
    ['Transfers to place, last month and this month', listTransfersToPlace(ledger, readOn)],
    ['Debts', ledger.debts.map((debt) => describeDebt(debt, ledger, today))],
    ['Payoff', describePayoff(ledger, today, { extra: 0, order: 'rate' })],
    ['Staples', [...describeStaples(ledger, today), ...describeOrderMail(ledger)]],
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
    const ledger = await syncMoney({ environment, now, openWallet })
    await syncOrderMail({ environment, now })
    return `Read ${ledger.accounts.length} accounts from Wallet.`
  },
  async report({ environment, today }) {
    return createReport(await readMoneyLedger(environment), environment, today)
  },
  async plan({ environment, today, restArguments }) {
    const planOptions = parsePlanOptions(restArguments)
    return describePayoff(await readMoneyLedger(environment), today, planOptions).join('\n')
  },
  async set({ environment, today, restArguments: [kind, flagName], readStandardInput }) {
    if (!Object.hasOwn(listNameByKind, kind ?? '') || flagName !== '--stdin') return null
    return setEntry({ kind, inputText: await readStandardInput(), environment, today })
  },
  async remove({ environment, restArguments: [kind, name] }) {
    if (!Object.hasOwn(listNameByKind, kind ?? '') || !name) return null
    await removeEntry({ kind, name, environment })
    return `Removed the ${kind}.`
  },
}

export async function runMoneyCommand(commandArguments, { environment = process.env, now = new Date(), openWallet = connectToWallet, readStandardInput = readProcessStandardInput, writeOutput = console.log } = {}) {
  const [commandName, ...restArguments] = commandArguments
  const outputText = Object.hasOwn(runByCommandName, commandName ?? '')
    ? await runByCommandName[commandName]({ environment, now, today: getToday(environment, now), openWallet, restArguments, readStandardInput })
    : null
  writeOutput(outputText ?? usageText)
  return outputText === null ? addUsageExitCode : 0
}

if (isMainModule(import.meta.url)) await runCommandLine(runMoneyCommand)
