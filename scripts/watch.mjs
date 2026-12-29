import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { addUsageExitCode, isMainModule, readProcessStandardInput, runCommandLine } from './command-line.mjs'
import { readJsonFile, withJsonFileLock, writeJsonFileAtomically, writePrivateFileAtomically } from '../lib/json-file.mjs'
import { isPlainObject } from '../lib/object-fields.mjs'
import { resolveDataPath } from '../lib/glissa-paths.mjs'

export const watchStateFailureExitCode = 255

const seedWindowMs = 86_400_000

class WatchUsageError extends Error {}

class WatchStateError extends Error {}

const mailDigestKeptMs = 7 * 86_400_000
const mailDigestGistMaximumLength = 200
const mailDigestHeading = '# Mail the watch read in the last 7 days, oldest read first'
const mailDigestLinePattern = /^- (\S+) /
const mailDigestFieldPattern = /^[^\s]+$/
const mailDigestMessagePattern = /\(received (\S+), thread (\S+)\)$/

export function getMailDigestFilePath(environment = process.env) {
  return environment.GLISSA_MAIL_DIGEST_FILE || resolveDataPath(environment, 'context', 'mail.md')
}

export function getWatchStateFilePath(environment = process.env) {
  return environment.GLISSA_WATCH_STATE_FILE || resolveDataPath(environment, 'context/watch-state.json')
}

const isoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

function normalizeIsoTimestamp(timestamp) {
  if (typeof timestamp !== 'string' || !isoTimestampPattern.test(timestamp)) return null
  const timestampMs = Date.parse(timestamp)
  if (Number.isNaN(timestampMs)) return null
  return new Date(timestampMs).toISOString()
}

function isValidIsoTimestamp(timestamp) {
  return normalizeIsoTimestamp(timestamp) !== null
}

const flightDesignatorPattern = /^[A-Z0-9]{2,3}\d{1,4}$/
const departureTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/
const pollingLeadMs = 4 * 3_600_000
const trackingEndsAfterDepartureMs = 24 * 3_600_000
const maxTrackedFlights = 20
const reportableDepartureShiftMs = 30 * 60_000
const landedStatusPattern = /arriv|landed/i

function isTrackedFlight(trackedFlight) {
  return isPlainObject(trackedFlight)
    && flightDesignatorPattern.test(trackedFlight.flight)
    && isValidDepartureTime(trackedFlight.departsAt)
    && (trackedFlight.reported === null || isPlainObject(trackedFlight.reported))
}

function isValidDepartureTime(departsAt) {
  return typeof departsAt === 'string' && departureTimePattern.test(departsAt) && !Number.isNaN(new Date(departsAt).getTime())
}

function validateWatchState(watchState) {
  if (!isPlainObject(watchState) || !isPlainObject(watchState.accounts)) throw new WatchStateError('Watch state is invalid')
  for (const accountState of Object.values(watchState.accounts)) {
    if (!isPlainObject(accountState) || !isValidIsoTimestamp(accountState.checkedAt)) throw new WatchStateError('Watch state is invalid')
  }
  const trackedFlights = watchState.flights ?? []
  const pendingFlightChanges = watchState.pendingFlightChanges ?? []
  if (!Array.isArray(trackedFlights) || !trackedFlights.every(isTrackedFlight) || !Array.isArray(pendingFlightChanges)) throw new WatchStateError('Watch state is invalid')
  return { accounts: watchState.accounts, flights: trackedFlights, pendingFlightChanges: pendingFlightChanges.map((flightChange) => ({ detectedAt: new Date(0).toISOString(), ...flightChange })) }
}

export async function readWatchState(watchStateFilePath) {
  try {
    return validateWatchState(await readJsonFile(watchStateFilePath))
  } catch (error) {
    if (error?.code === 'ENOENT') return { accounts: {}, flights: [], pendingFlightChanges: [] }
    if (error instanceof WatchStateError) throw error
    throw new WatchStateError('Watch state cannot be read')
  }
}

function writeWatchStateFile(watchStateFilePath, { accounts, flights, pendingFlightChanges }) {
  return writeJsonFileAtomically(watchStateFilePath, {
    accounts,
    ...(flights.length > 0 ? { flights } : {}),
    ...(pendingFlightChanges.length > 0 ? { pendingFlightChanges } : {}),
  })
}

async function withWatchStateLock(watchStateFilePath, runInsideLock) {
  await mkdir(dirname(watchStateFilePath), { recursive: true })
  return withJsonFileLock(watchStateFilePath, runInsideLock)
}

function parseCursorArguments(argumentsToParse) {
  const seedAccounts = []
  for (let argumentIndex = 0; argumentIndex < argumentsToParse.length; argumentIndex += 1) {
    const argument = argumentsToParse[argumentIndex]
    if (argument === '--json') continue
    if (argument !== '--seed') throw new WatchUsageError('Invalid command options')
    const account = argumentsToParse[argumentIndex + 1]
    if (!account || account.startsWith('--')) throw new WatchUsageError('--seed requires an account')
    seedAccounts.push(account)
    argumentIndex += 1
  }
  if (argumentsToParse.filter((argument) => argument === '--json').length !== 1) throw new WatchUsageError('cursor requires --json')
  return seedAccounts
}

function parseStandardInputArguments(argumentsToParse, command) {
  if (argumentsToParse.length === 1 && argumentsToParse[0] === '--stdin') return
  throw new WatchUsageError(`usage: watch.mjs ${command} --stdin < input.json`)
}

async function readStandardInputObject(readStandardInput) {
  let input
  try {
    input = JSON.parse(await readStandardInput())
  } catch {
    throw new WatchUsageError('Invalid watch input JSON')
  }
  if (!isPlainObject(input)) throw new WatchUsageError('Watch input must be a JSON object')
  return input
}

function formatCursorOutput(watchState) {
  const accounts = Object.fromEntries(Object.entries(watchState.accounts).map(([account, accountState]) => [account, {
    after: Math.floor(new Date(accountState.checkedAt).getTime() / 1_000),
  }]))
  return JSON.stringify({ accounts })
}

async function showCursor(argumentsToParse, watchStateFilePath, now, writeOutput) {
  const seedAccounts = parseCursorArguments(argumentsToParse)
  if (seedAccounts.length === 0) {
    writeOutput(formatCursorOutput(await readWatchState(watchStateFilePath)))
    return 0
  }
  return withWatchStateLock(watchStateFilePath, async () => {
    const watchState = await readWatchState(watchStateFilePath)
    const seedCheckedAt = new Date(now.getTime() - seedWindowMs).toISOString()
    seedAccounts.forEach((account) => {
      if (!Object.hasOwn(watchState.accounts, account)) watchState.accounts[account] = { checkedAt: seedCheckedAt }
    })
    await writeWatchStateFile(watchStateFilePath, watchState)
    writeOutput(formatCursorOutput(watchState))
    return 0
  })
}

function readAdvanceInput(watchInput) {
  const checkedAt = normalizeIsoTimestamp(watchInput.checkedAt)
  if (Object.keys(watchInput).length !== 2 || typeof watchInput.account !== 'string' || !watchInput.account || checkedAt === null) {
    throw new WatchUsageError('advance requires account and an ISO-8601 checkedAt timestamp with Z or UTC offset')
  }
  return { account: watchInput.account, checkedAt }
}

async function advanceCursor(argumentsToParse, watchStateFilePath, readStandardInput) {
  parseStandardInputArguments(argumentsToParse, 'advance')
  const { account, checkedAt } = readAdvanceInput(await readStandardInputObject(readStandardInput))
  return withWatchStateLock(watchStateFilePath, async () => {
    const watchState = await readWatchState(watchStateFilePath)
    watchState.accounts[account] = { checkedAt }
    await writeWatchStateFile(watchStateFilePath, watchState)
    return 0
  })
}

function readTrackInput(watchInput) {
  if (Object.keys(watchInput).length !== 2 || !flightDesignatorPattern.test(watchInput.flight) || !isValidDepartureTime(watchInput.departsAt)) throw new WatchUsageError('track requires flight as an airline designator and number such as DAL1234, and departsAt as a local time with its offset')
  return watchInput
}

async function trackFlight(argumentsToParse, watchStateFilePath, readStandardInput) {
  parseStandardInputArguments(argumentsToParse, 'track')
  const { flight, departsAt } = readTrackInput(await readStandardInputObject(readStandardInput))
  return withWatchStateLock(watchStateFilePath, async () => {
    const watchState = await readWatchState(watchStateFilePath)
    const isAlreadyTracked = watchState.flights.some((trackedFlight) => trackedFlight.flight === flight && trackedFlight.departsAt.slice(0, 10) === departsAt.slice(0, 10))
    if (!isAlreadyTracked && watchState.flights.length >= maxTrackedFlights) throw new WatchUsageError(`track holds at most ${maxTrackedFlights} flights`)
    if (!isAlreadyTracked) watchState.flights.push({ flight, departsAt, reported: null })
    await writeWatchStateFile(watchStateFilePath, watchState)
    return 0
  })
}

async function showFlightChanges(argumentsToParse, watchStateFilePath, writeOutput) {
  if (argumentsToParse.length > 0) throw new WatchUsageError('usage: watch.mjs flight-changes')
  writeOutput(JSON.stringify({ changes: (await readWatchState(watchStateFilePath)).pendingFlightChanges }))
  return 0
}

function readFlightToldInput(watchInput) {
  const detectedAt = normalizeIsoTimestamp(watchInput.detectedAt)
  if (Object.keys(watchInput).length !== 3 || typeof watchInput.flight !== 'string' || typeof watchInput.departsAt !== 'string' || detectedAt === null) {
    throw new WatchUsageError('flight-told requires flight, departsAt, and detectedAt as flight-changes printed them')
  }
  return { flight: watchInput.flight, departsAt: watchInput.departsAt, detectedAt }
}

async function settleToldFlightChanges(argumentsToParse, watchStateFilePath, readStandardInput) {
  parseStandardInputArguments(argumentsToParse, 'flight-told')
  const { flight, departsAt, detectedAt } = readFlightToldInput(await readStandardInputObject(readStandardInput))
  return withWatchStateLock(watchStateFilePath, async () => {
    const watchState = await readWatchState(watchStateFilePath)
    const isTold = (flightChange) => flightChange.flight === flight && flightChange.departsAt === departsAt && flightChange.detectedAt <= detectedAt
    const untoldFlightChanges = watchState.pendingFlightChanges.filter((flightChange) => !isTold(flightChange))
    if (untoldFlightChanges.length === watchState.pendingFlightChanges.length) throw new WatchUsageError('No pending change matches that flight, departsAt, and detectedAt')
    await writeWatchStateFile(watchStateFilePath, { ...watchState, pendingFlightChanges: untoldFlightChanges })
    return 0
  })
}

function isDueForPolling(trackedFlight, now) {
  return now.getTime() >= new Date(trackedFlight.departsAt).getTime() - pollingLeadMs
}

function readReportedDeparture(flightStatus) {
  return { estimatedOut: flightStatus.estimated_out ?? flightStatus.scheduled_out ?? null, gate: flightStatus.gate_origin ?? null, cancelled: flightStatus.cancelled === true }
}

function hasDepartureShifted(earlierEstimate, laterEstimate) {
  if (earlierEstimate === null || laterEstimate === null) return false
  return Math.abs(new Date(laterEstimate).getTime() - new Date(earlierEstimate).getTime()) >= reportableDepartureShiftMs
}

function readBaseline(trackedFlight, flightStatus) {
  return trackedFlight.reported ?? { estimatedOut: flightStatus.scheduled_out ?? null, gate: null, cancelled: false }
}

function findReportableChanges(previous, current) {
  return [
    current.cancelled && !previous.cancelled ? 'cancelled' : null,
    hasDepartureShifted(previous.estimatedOut, current.estimatedOut) ? 'delayed' : null,
    previous.gate !== null && current.gate !== null && previous.gate !== current.gate ? 'gate' : null,
  ].filter(Boolean)
}

function isTrackedFlightDone(flightStatus) {
  return landedStatusPattern.test(flightStatus.status ?? '')
}

function isTrackingOver(trackedFlight, now) {
  return now.getTime() > new Date(trackedFlight.departsAt).getTime() + trackingEndsAfterDepartureMs
}

export async function pollTrackedFlights({ watchStateFilePath = getWatchStateFilePath(), now = new Date(), readFlightStatus }) {
  const watchStateBeforePolling = await readWatchState(watchStateFilePath)
  const flightsDueForPolling = watchStateBeforePolling.flights.filter((trackedFlight) => isDueForPolling(trackedFlight, now) && !isTrackingOver(trackedFlight, now))
  const hasExpiredFlight = watchStateBeforePolling.flights.some((trackedFlight) => isTrackingOver(trackedFlight, now))
  if (flightsDueForPolling.length === 0 && !hasExpiredFlight) return watchStateBeforePolling.pendingFlightChanges.length > 0
  const flightStatusByKey = new Map()
  for (const trackedFlight of flightsDueForPolling) {
    const flightStatus = await readFlightStatus(trackedFlight.flight, trackedFlight.departsAt)
    if (flightStatus) flightStatusByKey.set(`${trackedFlight.flight} ${trackedFlight.departsAt}`, flightStatus)
  }
  return withWatchStateLock(watchStateFilePath, async () => {
    const watchState = await readWatchState(watchStateFilePath)
    watchState.flights = watchState.flights.flatMap((trackedFlight) => {
      const flightStatus = flightStatusByKey.get(`${trackedFlight.flight} ${trackedFlight.departsAt}`)
      if (isTrackingOver(trackedFlight, now)) return []
      if (!flightStatus) return [trackedFlight]
      if (isTrackedFlightDone(flightStatus)) return []
      const previous = readBaseline(trackedFlight, flightStatus)
      const current = readReportedDeparture(flightStatus)
      const changes = findReportableChanges(previous, current)
      if (changes.length === 0) return [{ ...trackedFlight, reported: { ...previous, gate: previous.gate ?? current.gate } }]
      watchState.pendingFlightChanges.push({ flight: trackedFlight.flight, departsAt: trackedFlight.departsAt, detectedAt: now.toISOString(), changes, status: flightStatus })
      return [{ ...trackedFlight, reported: current }]
    })
    await writeWatchStateFile(watchStateFilePath, watchState)
    return watchState.pendingFlightChanges.length > 0
  })
}

function collapseToOneLine(text, maximumLength) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, maximumLength)
}

function readDigestInputLine(digestInputLine, readAt) {
  const { account, receivedAt, sender, gist, threadId } = isPlainObject(digestInputLine) ? digestInputLine : {}
  const receivedAtMs = Date.parse(receivedAt)
  const isValid = mailDigestFieldPattern.test(account ?? '') && mailDigestFieldPattern.test(threadId ?? '') && typeof receivedAt === 'string' && !Number.isNaN(receivedAtMs)
    && typeof sender === 'string' && sender.trim() !== '' && typeof gist === 'string' && gist.trim() !== ''
  if (!isValid) throw new WatchUsageError('digest requires lines of {account, receivedAt, sender, gist, threadId}, receivedAt an ISO time and account and threadId without spaces')
  return `- ${readAt} ${account} ${collapseToOneLine(sender, 120)}: ${collapseToOneLine(gist, mailDigestGistMaximumLength)} (received ${new Date(receivedAtMs).toISOString()}, thread ${threadId})`
}

async function readMailDigestLines(mailDigestFilePath) {
  try {
    return (await readFile(mailDigestFilePath, 'utf8')).split('\n').filter((line) => mailDigestLinePattern.test(line))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

async function appendMailDigest(argumentsToParse, mailDigestFilePath, now, readStandardInput) {
  parseStandardInputArguments(argumentsToParse, 'digest')
  const { lines } = await readStandardInputObject(readStandardInput)
  if (!Array.isArray(lines)) throw new WatchUsageError('digest requires {"lines": [...]}')
  const newLines = lines.map((digestInputLine) => readDigestInputLine(digestInputLine, now.toISOString()))
  const oldestKeptMs = now.getTime() - mailDigestKeptMs
  await mkdir(dirname(mailDigestFilePath), { recursive: true })
  return withJsonFileLock(mailDigestFilePath, async () => {
    const lineByMessage = new Map([...(await readMailDigestLines(mailDigestFilePath)), ...newLines].map((line) => [mailDigestMessagePattern.exec(line)?.slice(1).join(' ') ?? line, line]))
    const keptLines = [...lineByMessage.values()]
      .filter((line) => Date.parse(mailDigestLinePattern.exec(line)[1]) >= oldestKeptMs)
      .sort((firstLine, secondLine) => firstLine.localeCompare(secondLine))
    await writePrivateFileAtomically(mailDigestFilePath, `${mailDigestHeading}\n\n${keptLines.join('\n')}${keptLines.length > 0 ? '\n' : ''}`)
    return 0
  })
}

export async function runWatchCommand(commandArguments, { watchStateFilePath = getWatchStateFilePath(), mailDigestFilePath = getMailDigestFilePath(), now = new Date(), writeOutput = console.log, writeError = console.error, readStandardInput = readProcessStandardInput } = {}) {
  const [command, ...argumentsToParse] = commandArguments
  const runByCommand = {
    cursor: () => showCursor(argumentsToParse, watchStateFilePath, now, writeOutput),
    advance: () => advanceCursor(argumentsToParse, watchStateFilePath, readStandardInput),
    track: () => trackFlight(argumentsToParse, watchStateFilePath, readStandardInput),
    'flight-changes': () => showFlightChanges(argumentsToParse, watchStateFilePath, writeOutput),
    digest: () => appendMailDigest(argumentsToParse, mailDigestFilePath, now, readStandardInput),
    'flight-told': () => settleToldFlightChanges(argumentsToParse, watchStateFilePath, readStandardInput),
  }
  try {
    if (!Object.hasOwn(runByCommand, command)) throw new WatchUsageError('Unknown command')
    return await runByCommand[command]()
  } catch (error) {
    if (error instanceof WatchUsageError) {
      writeError(error.message)
      return addUsageExitCode
    }
    if (error instanceof WatchStateError) {
      writeError(error.message)
      return watchStateFailureExitCode
    }
    throw error
  }
}

if (isMainModule(import.meta.url)) runCommandLine(runWatchCommand)
