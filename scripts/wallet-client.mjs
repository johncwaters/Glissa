import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { addDays, countDaysBetween } from './money-math.mjs'

const walletEndpoint = 'https://mcp.wallet.budgetbakers.com'
const walletReadToolNames = new Set(['get_client_profile', 'get_accounts', 'get_records_aggregation'])
const requestTimeoutMs = 30_000
const totalsLimit = 200
const accountsLimit = 20
const maxAccountPages = 10

async function readAuthorizationHeader() {
  const headerFilePath = join(homedir(), '.config', 'glissa', 'wallet-headers.txt')
  if (((await stat(headerFilePath)).mode & 0o077) !== 0) throw new Error('The Wallet token file is readable beyond the owner')
  const headerMatch = /^Authorization:\s*(Bearer \S+)\s*$/m.exec(await readFile(headerFilePath, 'utf8'))
  if (!headerMatch) throw new Error('The Wallet token file holds no token')
  return headerMatch[1]
}

export function parseWalletMessage(responseText) {
  const eventText = responseText.split('\n').filter((line) => line.startsWith('data:')).at(-1)?.slice('data:'.length)
  const messageText = (eventText ?? responseText).trim()
  if (messageText.length === 0) return null
  return JSON.parse(messageText)
}

async function postToWallet({ authorization, sessionId, message }) {
  const response = await fetch(walletEndpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(requestTimeoutMs),
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  })
  if (!response.ok) throw Object.assign(new Error(`Wallet answered with status ${response.status}`), { status: response.status })
  return { sessionId: response.headers.get('mcp-session-id'), message: parseWalletMessage(await response.text()) }
}

export async function connectToWallet() {
  const authorization = await readAuthorizationHeader()
  const { sessionId } = await postToWallet({
    authorization,
    message: { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'glissa-money', version: '1.0.0' } } },
  })
  await postToWallet({ authorization, sessionId, message: { method: 'notifications/initialized', params: {} } })
  let requestId = 1
  return async function callWalletTool(toolName, toolArguments) {
    if (!walletReadToolNames.has(toolName)) throw new Error(`Wallet tool ${toolName} is not a permitted read`)
    requestId += 1
    const { message } = await postToWallet({
      authorization, sessionId, message: { id: requestId, method: 'tools/call', params: { name: toolName, arguments: toolArguments } },
    })
    const toolResponse = message?.result
    if (!toolResponse || toolResponse.isError) {
      const [schemaRejection] = /^schema validation failed[^.\n]*/.exec(toolResponse?.content?.[0]?.text ?? '') ?? []
      throw new Error([`Wallet refused ${toolName}`, schemaRejection].filter(Boolean).join(': '))
    }
    return toolResponse.structuredContent ?? JSON.parse(toolResponse.content[0].text)
  }
}

async function readListPage(callWalletTool, toolName, toolArguments, listFieldName) {
  const page = await callWalletTool(toolName, toolArguments)
  const entries = page?.[listFieldName]
  if (!Array.isArray(entries)) throw new Error(`Wallet returned no ${listFieldName} list`)
  return { entries, nextOffset: page.nextOffset ?? null, total: page.total }
}

export async function requireSyncedWallet(callWalletTool) {
  const { syncState } = await callWalletTool('get_client_profile', {})
  if (syncState !== 'complete') throw new Error('Wallet has not finished syncing')
}

export async function readWalletAccounts(callWalletTool) {
  const accountsById = new Map()
  let offset = 0
  let expectedTotal = null
  for (let pageNumber = 1; pageNumber <= maxAccountPages; pageNumber += 1) {
    const { entries, nextOffset, total } = await readListPage(callWalletTool, 'get_accounts', { limit: accountsLimit, offset }, 'accounts')
    expectedTotal ??= total
    if (total !== expectedTotal) break
    for (const account of entries) accountsById.set(account.id, account)
    if (nextOffset === null) {
      if (accountsById.size !== expectedTotal) break
      return [...accountsById.values()]
    }
    offset = nextOffset
  }
  throw new Error('Wallet returned only part of the account list')
}

export async function readWalletTotals(callWalletTool, { fromDate, untilDate, groupBy }) {
  const { entries, nextOffset } = await readListPage(callWalletTool, 'get_records_aggregation', {
    recordDate: [`gte.${fromDate}`, `lt.${untilDate}`], groupBy, compute: ['amount:sum'], limit: totalsLimit, offset: 0,
  }, 'results')
  if (entries.length < totalsLimit && nextOffset === null) return entries
  const dayCount = countDaysBetween(fromDate, untilDate)
  if (dayCount <= 1) throw new Error(`Wallet holds too many totals on ${fromDate}`)
  const middleDate = addDays(fromDate, Math.floor(dayCount / 2))
  return [
    ...await readWalletTotals(callWalletTool, { fromDate, untilDate: middleDate, groupBy }),
    ...await readWalletTotals(callWalletTool, { fromDate: middleDate, untilDate, groupBy }),
  ]
}
