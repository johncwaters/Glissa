import { isCalendarDate } from '../lib/calendar-date.mjs'
import { isPlainObject } from '../lib/object-fields.mjs'
import { getPurchaseName, toMatchText } from './purchases.mjs'

const maxNameLength = 60
const minMatchWordLength = 3
const maxReceiptItems = 100
const maxItemQuantity = 999
export const listNameByKind = { budget: 'budgets', debt: 'debts', rule: 'rules', staple: 'staples', purchase: 'purchases', repeat: 'repeats' }

function requireText(entry, fieldName) {
  const text = entry[fieldName]
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > maxNameLength || /[\r\n]/.test(text)) throw new Error(`${fieldName} must be one line of 1 to ${maxNameLength} characters`)
}

function requireAmount(entry, fieldName) {
  if (typeof entry[fieldName] !== 'number' || !Number.isFinite(entry[fieldName]) || entry[fieldName] < 0) throw new Error(`${fieldName} must be a number of 0 or more`)
}

export function requireChoice(entry, fieldName, choices) {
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
    requireOptional(rule, ['payee', 'note', 'category', 'account', 'budgetCategory', 'store'], requireText)
    if (rule.treatAs === 'transfer' && (rule.budgetCategory || rule.store)) throw new Error('a transfer counts in no budget and pays for no order, so it takes no budgetCategory or store')
    if (!rule.payee && !rule.note && !rule.category && !rule.account) throw new Error('a rule needs a payee, note, category, or account')
  },
  staple(staple) {
    if (!Array.isArray(staple.words) || staple.words.length === 0) throw new Error('words must list at least one wording a product name carries')
    for (const word of staple.words) {
      requireText({ word }, 'word')
      if (toMatchText(word).trim().length < minMatchWordLength) throw new Error(`each of words needs ${minMatchWordLength} letters or more`)
    }
  },
  repeat(repeat) {
    requireText(repeat, 'payee')
    requireOptional(repeat, ['note'], requireText)
    requireOptional(repeat, ['amount'], requireAmount)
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
  rule: ['name', 'treatAs', 'payee', 'note', 'category', 'account', 'budgetCategory', 'store'],
  staple: ['name', 'words'],
  purchase: ['store', 'day', 'total', 'items'],
  repeat: ['name', 'payee', 'note', 'amount'],
}

const completeInputByKind = {
  debt: (input, today) => (typeof input.balance === 'number' ? { ...input, asOf: input.asOf ?? today } : input),
  purchase(input, today) {
    validateByKind.purchase(input, today)
    return { ...input, name: getPurchaseName(input) }
  },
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

function parseEntryJson(inputText) {
  try {
    return JSON.parse(inputText)
  } catch {
    throw new Error('The entry is not valid JSON')
  }
}

export function parseEntry({ kind, inputText, today }) {
  const statedInput = parseEntryJson(inputText)
  if (!isPlainObject(statedInput)) throw new Error('The entry must be one JSON object')
  const unknownFieldNames = Object.keys(statedInput).filter((fieldName) => !fieldNamesByKind[kind].includes(fieldName))
  if (unknownFieldNames.length > 0) throw new Error(`Unknown ${kind} fields: ${unknownFieldNames.join(', ')}`)
  const input = completeInputByKind[kind]?.(statedInput, today) ?? statedInput
  requireText(input, 'name')
  return input
}

export function addEntry(ledger, { kind, input, today }) {
  const savedEntries = ledger[listNameByKind[kind]]
  const savedEntry = savedEntries.find((entry) => entry.name.toLowerCase() === input.name.toLowerCase())
  const mergedEntry = Object.fromEntries(Object.entries({ ...savedEntry, ...input, ...linkAccount(kind, input, ledger.accounts) }).filter(([, value]) => value !== null))
  validateByKind[kind](mergedEntry, today)
  return { ...ledger, [listNameByKind[kind]]: [...removeNamedEntry(savedEntries, input.name), mergedEntry] }
}

export function removeEntry(ledger, { kind, name }) {
  const savedEntries = ledger[listNameByKind[kind]]
  const remainingEntries = removeNamedEntry(savedEntries, name)
  if (remainingEntries.length === savedEntries.length) throw new Error(`No ${kind} is named ${name}`)
  return { ...ledger, [listNameByKind[kind]]: remainingEntries }
}
