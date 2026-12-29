import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { addDays, countDaysBetween, isCalendarDate } from '../lib/calendar-date.mjs'
import { resolveGlissaConfigFilePath, resolveRepositoryPath } from '../lib/glissa-paths.mjs'
import { getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { readGlissaConfig } from './glissa-config.mjs'
import { logEvent } from './log.mjs'
import { addMonths } from './money-math.mjs'
import { textFromHtml } from './xpost.mjs'

const executeFile = promisify(execFile)
const parserVersion = 2
const orderHistoryMonths = 14
const maxDaysPerRead = 60
const overlapDays = 2
const maxMailsPerSearch = 200
const maxMailsPerRead = 50
const maxItemNameLength = 200
const mailCommandTimeoutMs = 60_000
const maxMailBytes = 32 * 1024 * 1024
const rateLimitErrorPattern = /rateLimitExceeded|\b429\b/i
const rateLimitBackoffMs = [2_000, 5_000]
const gmailReceiverName = 'mx.google.com'
const senderWrittenQuotePattern = /"(?:\\.|[^"\\])*"/g
const orderMailQuery = 'from:(target.com OR chewy.com OR albertsons.com) (subject:(order OR autoship OR refund) OR subject:"your receipt from")'
const stores = [
  { name: 'Target', domain: 'target.com', kind: 'order', orderSubject: /here['’]s your order/i, refundSubject: /your refund is on its way/i },
  { name: 'Chewy', domain: 'chewy.com', kind: 'order', orderSubject: /thanks for your chewy order|autoship order ready|order is on the way/i },
  { name: 'Albertsons', domain: 'albertsons.com', kind: 'grocery', orderSubject: /your receipt from albertsons/i },
]
const readSubjects = stores.flatMap(({ orderSubject, refundSubject }) => [orderSubject, refundSubject].filter(Boolean))
const monthNumberByAbbreviation = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' }
const departmentKeyByHeading = {
  PRODUCE: 'produce',
  MEAT: 'meat',
  SEAFOOD: 'meat',
  'MEAT/SEAFOOD': 'meat',
  'REFRIG/FROZEN': 'dairyFrozen',
  DAIRY: 'dairyFrozen',
  FROZEN: 'dairyFrozen',
  REFRIGERATED: 'dairyFrozen',
  'BAKED GOODS': 'bakery',
  BAKERY: 'bakery',
  DELI: 'deli',
  'PREPARED FOODS': 'deli',
  'FOOD SERVICE': 'deli',
  GROCERY: 'pantry',
  BEVERAGES: 'pantry',
  SNACKS: 'pantry',
  CANDY: 'pantry',
  BULK: 'pantry',
  'GROC NONEDIBLE': 'nonFood',
  'GEN MERCHANDISE': 'nonFood',
  'GENERAL MERCHANDISE': 'nonFood',
  GM: 'nonFood',
  HBC: 'nonFood',
  'GM/HBC': 'nonFood',
  'HEALTH & BEAUTY': 'nonFood',
  'PERSONAL CARE': 'nonFood',
  HOUSEHOLD: 'nonFood',
  FLORAL: 'nonFood',
  PHARMACY: 'nonFood',
  PET: 'nonFood',
  BABY: 'nonFood',
  LIQUOR: 'nonFood',
  'BEER/WINE': 'nonFood',
  ALCOHOL: 'nonFood',
  TOBACCO: 'nonFood',
}
export const groceryDepartmentKeys = ['produce', 'meat', 'dairyFrozen', 'bakery', 'deli', 'pantry', 'nonFood', 'other']
export const groceryDepartmentLabels = {
  produce: 'Produce',
  meat: 'Meat & seafood',
  dairyFrozen: 'Dairy & frozen',
  bakery: 'Bakery',
  deli: 'Deli',
  pantry: 'Pantry & grocery',
  nonFood: 'Non-food',
  other: 'Other',
}

const cardTenderPattern = /\b(?:card ending in|visa|mastercard|amex|american express|discover|debit|credit|apple pay|google pay|samsung pay|tap to pay)\b/i
const nonCardTenderPattern = /^(?:other|cash|gift\s*card|ebt|snap|wic|check|voucher|coupon|rewards?|points|store\s*credit|fsa|hsa)$/i
const boundedAmountPattern = /^(-)?\$([\d,]{1,12}\.\d{2})$/

export function mapGroceryDepartment(rawHeading) {
  const normalizedHeading = rawHeading.trim().replace(/\s+/g, ' ').toUpperCase()
  return departmentKeyByHeading[normalizedHeading] ?? 'other'
}

function hasKnownGroceryDepartment(line) {
  const normalizedHeading = line.trim().replace(/\s+/g, ' ').toUpperCase()
  return Object.hasOwn(departmentKeyByHeading, normalizedHeading)
}

function roundCents(amount) {
  return Math.round(amount * 100) / 100
}

function toSignedAmount(line) {
  const match = boundedAmountPattern.exec(line ?? '')
  if (!match || !/\d/.test(match[2])) return null
  const magnitude = Number(match[2].replaceAll(',', ''))
  const rounded = roundCents(match[1] ? -magnitude : magnitude)
  return Number.isFinite(rounded) ? rounded : null
}

function parseReceiptDate(mailLines) {
  const receiptDateMatch = /Here is your receipt from (\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(mailLines.join('\n'))
  if (receiptDateMatch) {
    const receiptDate = `${receiptDateMatch[3]}-${receiptDateMatch[1].padStart(2, '0')}-${receiptDateMatch[2].padStart(2, '0')}`
    if (isCalendarDate(receiptDate)) return receiptDate
  }
  const authDateValue = readLabeledValue(mailLines, /^Authorization Date$/i) ?? ''
  const authMatch = /^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})$/.exec(authDateValue)
  const monthNumber = authMatch ? monthNumberByAbbreviation[authMatch[1].toLowerCase()] : null
  if (!monthNumber) return null
  const authDate = `${authMatch[3]}-${monthNumber}-${authMatch[2].padStart(2, '0')}`
  return isCalendarDate(authDate) ? authDate : null
}

function readRegularPriceAfter(itemLines, startIndex) {
  const singleLineMatch = /^Regular Price\s+\$([\d,]{1,12}\.\d{2})$/i.exec(itemLines[startIndex] ?? '')
  if (singleLineMatch) return { regularPrice: toAmount(singleLineMatch[1]), consumed: 1 }
  if (!/^Regular Price$/i.test(itemLines[startIndex] ?? '')) return { regularPrice: null, consumed: 0 }
  const twoCellAmount = toSignedAmount(itemLines[startIndex + 1])
  if (twoCellAmount === null || twoCellAmount < 0) return { regularPrice: null, consumed: 0 }
  return { regularPrice: twoCellAmount, consumed: 2 }
}

function readQuantityAfter(itemLines, startIndex) {
  const singleLineMatch = /^Quantity:\s*(\d{1,3})$/i.exec(itemLines[startIndex] ?? '')
  if (singleLineMatch) return { quantity: Number(singleLineMatch[1]), consumed: 1 }
  if (/^Quantity:?$/i.test(itemLines[startIndex] ?? '') && /^\d{1,3}$/.test(itemLines[startIndex + 1] ?? '')) {
    return { quantity: Number(itemLines[startIndex + 1]), consumed: 2 }
  }
  return { quantity: 1, consumed: 0 }
}

function parseAlbertsonsItemAt(itemLines, startIndex, department) {
  const lineTotal = toSignedAmount(itemLines[startIndex + 1])
  if (lineTotal === null) return null
  let nextIndex = startIndex + 2
  const { quantity: parsedQuantity, consumed: quantityConsumed } = readQuantityAfter(itemLines, nextIndex)
  nextIndex += quantityConsumed
  const { regularPrice, consumed: regularPriceConsumed } = readRegularPriceAfter(itemLines, nextIndex)
  nextIndex += regularPriceConsumed
  const isNegativeLine = lineTotal < 0
  const quantity = isNegativeLine ? 0 : parsedQuantity
  const unitPrice = !isNegativeLine && parsedQuantity > 0 ? roundCents(lineTotal / parsedQuantity) : null
  const item = {
    name: itemLines[startIndex].slice(0, maxItemNameLength),
    quantity,
    price: unitPrice,
    lineTotal,
    ...(regularPrice !== null ? { regularPrice } : {}),
    department,
  }
  return { item, nextIndex, voidQuantity: isNegativeLine ? parsedQuantity : 0 }
}

function cancelVoidedItem(items, negativeItem, voidQuantity) {
  const matchingIndex = items.findLastIndex((candidate) =>
    candidate.quantity > 0 && candidate.name.toLowerCase() === negativeItem.name.toLowerCase()
    && roundCents(candidate.lineTotal + negativeItem.lineTotal) === 0
  )
  if (matchingIndex < 0) return
  const matchedItem = items[matchingIndex]
  items[matchingIndex] = { ...matchedItem, quantity: Math.max(0, matchedItem.quantity - voidQuantity) }
}

function parseAlbertsonsItems(itemLines) {
  const items = []
  let department = 'other'
  let lineIndex = 0
  while (lineIndex < itemLines.length) {
    const parsedItem = parseAlbertsonsItemAt(itemLines, lineIndex, department)
    if (parsedItem) {
      if (parsedItem.voidQuantity > 0) cancelVoidedItem(items, parsedItem.item, parsedItem.voidQuantity)
      items.push(parsedItem.item)
      lineIndex = parsedItem.nextIndex
      continue
    }
    if (hasKnownGroceryDepartment(itemLines[lineIndex])) department = mapGroceryDepartment(itemLines[lineIndex])
    lineIndex += 1
  }
  return items
}

function readLabeledAmount(lines, labelPattern, isFromEnd = false) {
  const labelIndex = isFromEnd ? lines.findLastIndex((line) => labelPattern.test(line)) : lines.findIndex((line) => labelPattern.test(line))
  return labelIndex >= 0 ? toSignedAmount(lines[labelIndex + 1]) : null
}

function readLabeledValue(lines, labelPattern) {
  const labelIndex = lines.findIndex((line) => labelPattern.test(line))
  return labelIndex >= 0 ? (lines[labelIndex + 1] ?? null) : null
}

function classifyTenderHeader(transactionLines, amountIndex, stopIndex) {
  const headerLines = transactionLines.slice(Math.max(stopIndex, amountIndex - 4), amountIndex)
  if (headerLines.some((line) => cardTenderPattern.test(line))) return 'card'
  const nearestLabel = headerLines.at(-1) ?? ''
  return nonCardTenderPattern.test(nearestLabel) ? 'nonCard' : 'unknown'
}

function readCardTenderTotal(transactionLines) {
  let tenderCount = 0
  let cardSum = 0
  let hasUnknownTender = false
  let lastAmountEnd = 0
  for (let lineIndex = 0; lineIndex < transactionLines.length; lineIndex += 1) {
    if (!/^Amount$/i.test(transactionLines[lineIndex])) continue
    const tenderAmount = toSignedAmount(transactionLines[lineIndex + 1])
    if (tenderAmount === null) continue
    tenderCount += 1
    const tenderKind = classifyTenderHeader(transactionLines, lineIndex, lastAmountEnd)
    if (tenderKind === 'card') cardSum += tenderAmount
    if (tenderKind === 'unknown') hasUnknownTender = true
    lastAmountEnd = lineIndex + 2
  }
  if (tenderCount === 0 || hasUnknownTender) return null
  return roundCents(cardSum)
}

function createReceiptFallbackId({ day, total, authorizationTime, items }) {
  const itemSignature = items.map(({ name, quantity, lineTotal }) => `${name}:${quantity}:${lineTotal}`).join('|')
  return createHash('sha256').update(`${day}|${total.toFixed(2)}|${authorizationTime ?? ''}|${itemSignature}`).digest('hex').slice(0, 16)
}

function isValidReferenceNumber(candidate) {
  if (!/^(?=.*\d)[A-Z0-9-]{4,32}$/i.test(candidate)) return false
  return !/^0+$/.test(candidate.replaceAll('-', ''))
}

function parseAlbertsonsTransaction(transactionLines, fallbackDetails) {
  const referenceCandidate = readLabeledValue(transactionLines, /^Reference Number$/i) ?? ''
  const referenceNumber = isValidReferenceNumber(referenceCandidate) ? referenceCandidate : null
  const authorizationTime = readLabeledValue(transactionLines, /^Authorization Time$/i)
  const rawOrderId = referenceNumber ?? createReceiptFallbackId({ ...fallbackDetails, authorizationTime })
  return {
    orderId: `${fallbackDetails.day}:${rawOrderId}`,
    cardTotal: readCardTenderTotal(transactionLines),
  }
}

function parseAlbertsonsReceipt({ mailId, messageId, mailDay, store, mailLines }) {
  const unusableMail = { mailId, day: mailDay, mailDay, isUsable: false }
  const receiptDay = parseReceiptDate(mailLines)
  const itemsStart = mailLines.findIndex((line) => /^Total Price$/i.test(line))
  const itemsEnd = itemsStart >= 0 ? mailLines.findIndex((line, lineIndex) => lineIndex > itemsStart && /^Total Items\b/i.test(line)) : -1
  if (!receiptDay || itemsStart < 0 || itemsEnd < 0) return unusableMail
  const items = parseAlbertsonsItems(mailLines.slice(itemsStart + 1, itemsEnd))
  if (items.length === 0) return unusableMail
  const supportIndex = mailLines.findIndex((line, lineIndex) => lineIndex > itemsEnd && /^For Customer Support\b/i.test(line))
  const tailLines = mailLines.slice(itemsEnd, supportIndex > itemsEnd ? supportIndex : mailLines.length)
  const transactionIndex = tailLines.findIndex((line) => /^Transaction Details$/i.test(line))
  const summaryLines = transactionIndex >= 0 ? tailLines.slice(0, transactionIndex) : tailLines
  const transactionLines = transactionIndex >= 0 ? tailLines.slice(transactionIndex + 1) : []
  const total = readLabeledAmount(summaryLines, /^Total$/i, true)
  if (total === null || total < 0) return unusableMail
  const { orderId, cardTotal } = parseAlbertsonsTransaction(transactionLines, { day: receiptDay, total, items })
  return {
    mailId, messageId, day: receiptDay, mailDay, isUsable: true, store: store.name, storeKind: store.kind,
    orderId, isRefund: false, total,
    subtotal: readLabeledAmount(summaryLines, /^Subtotal$/i) ?? total,
    savings: Math.abs(readLabeledAmount(summaryLines, /^Total Savings$/i) ?? 0),
    tax: readLabeledAmount(summaryLines, /^Sales Tax$/i) ?? 0,
    cardTotal, items,
  }
}

function isRateLimitError(error) {
  return rateLimitErrorPattern.test(String(error?.stderr || error?.message || ''))
}

async function runMailCommand({ accountAlias, commandName, mailArguments, environment, retryBackoffMs = rateLimitBackoffMs }) {
  const mailCommand = environment.GLISSA_MAIL_SEARCH_COMMAND || resolveRepositoryPath('scripts', 'gog-calendar.sh')
  const commandArguments = [
    '--account', accountAlias, '--readonly', '--enable-commands-exact', commandName, '--no-input', '--json', ...mailArguments,
  ]
  for (let attempt = 0; attempt <= retryBackoffMs.length; attempt += 1) {
    try {
      const { stdout } = await executeFile(mailCommand, commandArguments, { env: environment, timeout: mailCommandTimeoutMs, maxBuffer: maxMailBytes })
      return JSON.parse(stdout)
    } catch (error) {
      if (attempt >= retryBackoffMs.length || !isRateLimitError(error)) throw error
      await delay(retryBackoffMs[attempt])
    }
  }
}

async function searchMails({ accountAlias, startDay, endDay, environment, retryBackoffMs }) {
  const toEpochSeconds = (day) => Date.parse(`${day}T00:00:00Z`) / 1000
  const { messages } = await runMailCommand({
    accountAlias, commandName: 'gmail.messages.search', environment, retryBackoffMs,
    mailArguments: ['gmail', 'messages', 'search', `${orderMailQuery} after:${toEpochSeconds(startDay)} before:${toEpochSeconds(addDays(endDay, 1))}`, '--max', String(maxMailsPerSearch)],
  })
  const foundMails = messages ?? []
  if (!Array.isArray(foundMails)) throw new Error('mail search output is not a list')
  const dayCount = countDaysBetween(startDay, endDay)
  if (foundMails.length < maxMailsPerSearch || dayCount === 0) return foundMails
  const middleDay = addDays(startDay, Math.floor(dayCount / 2))
  return [
    ...await searchMails({ accountAlias, startDay: addDays(middleDay, 1), endDay, environment, retryBackoffMs }),
    ...await searchMails({ accountAlias, startDay, endDay: middleDay, environment, retryBackoffMs }),
  ]
}

function findHtml(part) {
  if (part?.mimeType === 'text/html' && part.body?.data) return Buffer.from(part.body.data, 'base64url').toString('utf8')
  return (part?.parts ?? []).map(findHtml).find((html) => html !== '') ?? ''
}

function readTopmostHeader(payload, headerName) {
  return payload?.headers?.find(({ name }) => name.toLowerCase() === headerName)?.value
}

function readAuthenticatedDomain(payload) {
  const topmostVerdicts = readTopmostHeader(payload, 'authentication-results') ?? ''
  const [receiverName, ...verdicts] = topmostVerdicts.replace(senderWrittenQuotePattern, '').split(';').map((verdict) => verdict.trim())
  if (receiverName !== gmailReceiverName) return null
  const domainVerdicts = verdicts.filter((verdict) => /^dmarc=/i.test(verdict))
  if (domainVerdicts.length !== 1) return null
  return /^dmarc=pass(?:\s+\([^()]*\))?\s+header\.from=([a-z0-9.-]+)$/i.exec(domainVerdicts[0])?.[1].toLowerCase() ?? null
}

function toMailLines(html) {
  const htmlWithLineBreaks = html
    .replace(/<!--[\s\S]*?-->|<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<img\b[^>]*\balt\s*=\s*"([^"]+)"[^>]*>/gi, '\n[image: $1]\n')
    .replace(/<\/?(?:p|div|tr|td|th|table|tbody|li|ul|ol|h[1-6]|br|section|center)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return textFromHtml(htmlWithLineBreaks)
    .replace(/[\u200b-\u200f\ufeff\u00ad\u2007]|\u034f/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function toAmount(amountText) {
  if (amountText === undefined || amountText.length > 15 || !/\d/.test(amountText)) return null
  const amount = Number(amountText.replaceAll(',', ''))
  return Number.isFinite(amount) ? roundCents(amount) : null
}

function parseItems(mailLines) {
  const items = []
  let itemStartIndex = 0
  for (const [lineIndex, line] of mailLines.entries()) {
    const quantityText = /^Qty:\s*(\d{1,3})$/i.exec(line)?.[1]
    if (!quantityText) continue
    const linesBefore = mailLines.slice(itemStartIndex, lineIndex)
    const imageNames = new Set(linesBefore.map((lineBefore) => /^\[image: (.+)\]$/.exec(lineBefore)?.[1]))
    const name = linesBefore.findLast((lineBefore) => imageNames.has(lineBefore))
    const priceText = /^\$([\d,]+(?:\.\d{1,2})?)(?:\s*\/\s*ea)?$/i.exec(mailLines[lineIndex + 1] ?? '')?.[1]
    if (name) items.push({ name: name.slice(0, maxItemNameLength), quantity: Number(quantityText), price: toAmount(priceText) })
    itemStartIndex = lineIndex + 1
  }
  return items
}

function findStore(senderDomain) {
  return stores.find(({ domain }) => senderDomain === domain || senderDomain?.endsWith(`.${domain}`))
}

function parseOrderMail({ mailId, day: mailDay, subject, payload }) {
  const unusableMail = { mailId, day: mailDay, mailDay, isUsable: false }
  const store = findStore(readAuthenticatedDomain(payload))
  const isRefund = store?.refundSubject?.test(subject) ?? false
  if (!store || (!isRefund && !store.orderSubject.test(subject))) return unusableMail
  const messageId = readTopmostHeader(payload, 'message-id') ?? mailId
  const mailLines = toMailLines(findHtml(payload))
  if (store.kind === 'grocery') return parseAlbertsonsReceipt({ mailId, messageId, mailDay, store, mailLines })
  const mailText = mailLines.join('\n')
  const orderId = /order #\s*(\d{6,20})\b/i.exec(mailText)?.[1]
  const items = parseItems(mailLines)
  if (!orderId || items.length === 0) return unusableMail
  return { mailId, messageId, day: mailDay, mailDay, isUsable: true, store: store.name, storeKind: store.kind, orderId, isRefund, total: toAmount(/order total:?\s*\$([\d,]+\.\d{2})/i.exec(mailText)?.[1]), items }
}

async function openMail({ accountAlias, id, subject, internalDateIso, timeZone, environment, retryBackoffMs }) {
  const mailDay = getLocalDateAndMinutes(new Date(internalDateIso), timeZone).calendarDate
  try {
    const { message } = await runMailCommand({ accountAlias, commandName: 'gmail.get', mailArguments: ['gmail', 'get', id, '--format', 'full'], environment, retryBackoffMs })
    return parseOrderMail({ mailId: id, day: mailDay, subject, payload: message.payload })
  } catch (error) {
    if (error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error
    return { mailId: id, day: mailDay, mailDay, isUsable: false }
  }
}

async function readMailbox({ accountAlias, readThrough, heldMailIds, today, timeZone, environment, retryBackoffMs }) {
  const startDay = readThrough ? addDays(readThrough, -overlapDays) : `${addMonths(today.slice(0, 7), -orderHistoryMonths)}-01`
  const lastDayOfRead = addDays(startDay, maxDaysPerRead)
  const endDay = lastDayOfRead < today ? lastDayOfRead : today
  const foundMails = await searchMails({ accountAlias, startDay, endDay: endDay === today ? addDays(today, 1) : endDay, environment, retryBackoffMs })
  const unreadMails = foundMails
    .filter(({ id, subject }) => !heldMailIds.has(id) && readSubjects.some((subjectPattern) => subjectPattern.test(subject ?? '')))
    .toReversed()
  const orderMails = []
  for (const mail of unreadMails.slice(0, maxMailsPerRead)) {
    try {
      orderMails.push(await openMail({ ...mail, accountAlias, timeZone, environment, retryBackoffMs }))
    } catch (error) {
      logEvent('money', 'order_mail_failed', { account: accountAlias, reason: String(error?.stderr || error?.message || 'unknown').trim().slice(0, 200) })
      return { orderMails, readThrough, hasFailed: true }
    }
  }
  return { orderMails, readThrough: unreadMails.length > maxMailsPerRead ? orderMails.at(-1).mailDay : endDay, hasFailed: false }
}

export function createEmptyOrderMail() {
  return { orderMails: [], mailboxes: {}, orderMailParserVersion: parserVersion }
}

export function dropMailReadByOlderParser(ledger) {
  return ledger.orderMailParserVersion === parserVersion ? ledger : { ...ledger, ...createEmptyOrderMail() }
}

function listHeldMailIds(orderMails) {
  const heldMailIds = new Set()
  for (const mail of orderMails) {
    heldMailIds.add(mail.mailId)
    for (const seenMailId of mail.mailIds ?? []) heldMailIds.add(seenMailId)
  }
  return heldMailIds
}

export async function readOrderMails({ environment, ledger, today, timeZone, retryBackoffMs = rateLimitBackoffMs }) {
  const accountAliases = readGlissaConfig(resolveGlissaConfigFilePath(environment)).accounts.map(({ alias }) => alias)
  const heldMailIds = listHeldMailIds(ledger.orderMails)
  const mailboxReads = await Promise.all(accountAliases.map(async (accountAlias) => {
    const readThrough = ledger.mailboxes[accountAlias]?.readThrough ?? null
    try {
      return { accountAlias, ...await readMailbox({ accountAlias, readThrough, heldMailIds, today, timeZone, environment, retryBackoffMs }) }
    } catch (error) {
      logEvent('money', 'order_mail_failed', { account: accountAlias, reason: String(error?.stderr || error?.message || 'unknown').trim().slice(0, 200) })
      return { accountAlias, hasFailed: true, orderMails: [], readThrough }
    }
  }))
  return {
    orderMails: mailboxReads.flatMap(({ orderMails }) => orderMails),
    mailboxes: Object.fromEntries(mailboxReads.map(({ accountAlias, readThrough, hasFailed }) => [accountAlias, { readThrough, hasFailed }])),
  }
}

export function addOrderMails(ledger, { orderMails, mailboxes }) {
  const identityOf = ({ mailId, messageId }) => messageId ?? mailId
  const mailByIdentity = new Map()
  for (const mail of [...ledger.orderMails, ...orderMails]) {
    const identity = identityOf(mail)
    const previous = mailByIdentity.get(identity)
    const mergedMailIds = [...new Set([...(previous?.mailIds ?? (previous ? [previous.mailId] : [])), ...(mail.mailIds ?? []), mail.mailId])]
    mailByIdentity.set(identity, { ...(previous ?? mail), mailIds: mergedMailIds })
  }
  return { ...ledger, mailboxes, orderMails: [...mailByIdentity.values()] }
}

export function describeOrderMail({ orderMails, mailboxes }) {
  const mailboxReads = Object.entries(mailboxes).map(([accountAlias, { readThrough, hasFailed }]) => `${accountAlias} ${readThrough ?? 'never'}${hasFailed ? ', last read failed' : ''}`)
  const storesWithUnreadRefunds = stores.filter(({ name, refundSubject }) => !refundSubject && orderMails.some(({ store }) => store === name))
  const unusableCount = orderMails.filter(({ isUsable }) => !isUsable).length
  return [
    `Target, Chewy, and Albertsons order mail read through: ${mailboxReads.join('; ') || 'never'}`,
    ...(unusableCount > 0 ? [`Order mails that could not be used: ${unusableCount}`] : []),
    ...storesWithUnreadRefunds.map(({ name }) => `${name} refunds are not read, so a returned ${name} item still counts as bought`),
  ]
}
