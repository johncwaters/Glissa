import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'
import { resolveGlissaConfigFilePath, resolveRepositoryPath } from '../lib/glissa-paths.mjs'
import { getLocalDateAndMinutes } from '../lib/time-zone.mjs'
import { readGlissaConfig } from './glissa-config.mjs'
import { logEvent } from './log.mjs'
import { addMonths } from './money-math.mjs'
import { textFromHtml } from './xpost.mjs'

const executeFile = promisify(execFile)
const parserVersion = 1
const orderHistoryMonths = 14
const maxDaysPerRead = 60
const overlapDays = 2
const maxMailsPerSearch = 200
const maxMailsPerRead = 50
const maxItemNameLength = 200
const mailCommandTimeoutMs = 60_000
const maxMailBytes = 32 * 1024 * 1024
const gmailReceiverName = 'mx.google.com'
const senderWrittenQuotePattern = /"(?:\\.|[^"\\])*"/g
const orderMailQuery = 'from:(target.com OR chewy.com) subject:(order OR autoship OR refund)'
const stores = [
  { name: 'Target', domain: 'target.com', orderSubject: /here['’]s your order/i, refundSubject: /your refund is on its way/i },
  { name: 'Chewy', domain: 'chewy.com', orderSubject: /thanks for your chewy order|autoship order ready|order is on the way/i },
]
const readSubjects = stores.flatMap(({ orderSubject, refundSubject }) => [orderSubject, refundSubject].filter(Boolean))

async function runMailCommand({ accountAlias, commandName, mailArguments, environment }) {
  const mailCommand = environment.GLISSA_MAIL_SEARCH_COMMAND || resolveRepositoryPath('scripts', 'gog-calendar.sh')
  const { stdout } = await executeFile(mailCommand, [
    '--account', accountAlias, '--readonly', '--enable-commands-exact', commandName, '--no-input', '--json', ...mailArguments,
  ], { env: environment, timeout: mailCommandTimeoutMs, maxBuffer: maxMailBytes })
  return JSON.parse(stdout)
}

async function searchMails({ accountAlias, startDay, endDay, environment }) {
  const toEpochSeconds = (day) => Date.parse(`${day}T00:00:00Z`) / 1000
  const { messages } = await runMailCommand({
    accountAlias, commandName: 'gmail.messages.search', environment,
    mailArguments: ['gmail', 'messages', 'search', `${orderMailQuery} after:${toEpochSeconds(startDay)} before:${toEpochSeconds(addDays(endDay, 1))}`, '--max', String(maxMailsPerSearch)],
  })
  const foundMails = messages ?? []
  if (!Array.isArray(foundMails)) throw new Error('mail search output is not a list')
  const dayCount = countDaysBetween(startDay, endDay)
  if (foundMails.length < maxMailsPerSearch || dayCount === 0) return foundMails
  const middleDay = addDays(startDay, Math.floor(dayCount / 2))
  return [
    ...await searchMails({ accountAlias, startDay: addDays(middleDay, 1), endDay, environment }),
    ...await searchMails({ accountAlias, startDay, endDay: middleDay, environment }),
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
  return amountText === undefined ? null : Number(amountText.replaceAll(',', ''))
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

function parseOrderMail({ mailId, day, subject, payload }) {
  const unusableMail = { mailId, day, isUsable: false }
  const store = findStore(readAuthenticatedDomain(payload))
  const isRefund = store?.refundSubject?.test(subject) ?? false
  if (!store || (!isRefund && !store.orderSubject.test(subject))) return unusableMail
  const mailLines = toMailLines(findHtml(payload))
  const mailText = mailLines.join('\n')
  const orderId = /order #\s*(\d{6,20})\b/i.exec(mailText)?.[1]
  const items = parseItems(mailLines)
  if (!orderId || items.length === 0) return unusableMail
  return { mailId, messageId: readTopmostHeader(payload, 'message-id') ?? mailId, day, isUsable: true, store: store.name, orderId, isRefund, total: toAmount(/order total:?\s*\$([\d,]+\.\d{2})/i.exec(mailText)?.[1]), items }
}

async function openMail({ accountAlias, id, subject, internalDateIso, timeZone, environment }) {
  const day = getLocalDateAndMinutes(new Date(internalDateIso), timeZone).calendarDate
  try {
    const { message } = await runMailCommand({ accountAlias, commandName: 'gmail.get', mailArguments: ['gmail', 'get', id, '--format', 'full'], environment })
    return parseOrderMail({ mailId: id, day, subject, payload: message.payload })
  } catch (error) {
    if (error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error
    return { mailId: id, day, isUsable: false }
  }
}

async function readMailbox({ accountAlias, readThrough, heldMailIds, today, timeZone, environment }) {
  const startDay = readThrough ? addDays(readThrough, -overlapDays) : `${addMonths(today.slice(0, 7), -orderHistoryMonths)}-01`
  const lastDayOfRead = addDays(startDay, maxDaysPerRead)
  const endDay = lastDayOfRead < today ? lastDayOfRead : today
  const foundMails = await searchMails({ accountAlias, startDay, endDay: endDay === today ? addDays(today, 1) : endDay, environment })
  const unreadMails = foundMails
    .filter(({ id, subject }) => !heldMailIds.has(id) && readSubjects.some((subjectPattern) => subjectPattern.test(subject ?? '')))
    .toReversed()
  const orderMails = []
  for (const mail of unreadMails.slice(0, maxMailsPerRead)) orderMails.push(await openMail({ ...mail, accountAlias, timeZone, environment }))
  return { orderMails, readThrough: unreadMails.length > maxMailsPerRead ? orderMails.at(-1).day : endDay }
}

export function createEmptyOrderMail() {
  return { orderMails: [], mailboxes: {}, orderMailParserVersion: parserVersion }
}

export function dropMailReadByOlderParser(ledger) {
  return ledger.orderMailParserVersion === parserVersion ? ledger : { ...ledger, ...createEmptyOrderMail() }
}

export async function readOrderMails({ environment, ledger, today, timeZone }) {
  const accountAliases = readGlissaConfig(resolveGlissaConfigFilePath(environment)).accounts.map(({ alias }) => alias)
  const heldMailIds = new Set(ledger.orderMails.map(({ mailId }) => mailId))
  const mailboxReads = await Promise.all(accountAliases.map(async (accountAlias) => {
    const readThrough = ledger.mailboxes[accountAlias]?.readThrough ?? null
    try {
      return { accountAlias, hasFailed: false, ...await readMailbox({ accountAlias, readThrough, heldMailIds, today, timeZone, environment }) }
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
  const mailByIdentity = new Map([...orderMails, ...ledger.orderMails].map((mail) => [identityOf(mail), mail]))
  return { ...ledger, mailboxes, orderMails: [...mailByIdentity.values()] }
}

export function isOrderMailDue({ mailboxes }, today) {
  const mailboxReads = Object.values(mailboxes)
  return mailboxReads.length === 0 || mailboxReads.some(({ readThrough }) => readThrough === null || readThrough < today)
}

export function describeOrderMail({ orderMails, mailboxes }) {
  const mailboxReads = Object.entries(mailboxes).map(([accountAlias, { readThrough, hasFailed }]) => `${accountAlias} ${readThrough ?? 'never'}${hasFailed ? ', last read failed' : ''}`)
  const storesWithUnreadRefunds = stores.filter(({ name, refundSubject }) => !refundSubject && orderMails.some(({ store }) => store === name))
  const unusableCount = orderMails.filter(({ isUsable }) => !isUsable).length
  return [
    `Target and Chewy order mail read through: ${mailboxReads.join('; ') || 'never'}`,
    ...(unusableCount > 0 ? [`Order mails that could not be used: ${unusableCount}`] : []),
    ...storesWithUnreadRefunds.map(({ name }) => `${name} refunds are not read, so a returned ${name} item still counts as bought`),
  ]
}
