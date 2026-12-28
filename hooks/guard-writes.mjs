import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeBrowseAction, readOperatorTurn } from './browse-judge.mjs';
import { readRecordedPageHost } from './browse-page-origin.mjs';
import {
  carriesStatedProvenance,
  decideToolPermission,
  plainEventRecurrence,
  readNavigationHostnameToResolve,
  seriesMasterEventRecurrence,
  seriesOccurrenceEventRecurrence,
  unreadableEventRecurrence
} from './guard-writes-core.mjs';
import { listRecordedBufferDraftsAtSlot, markUntouchedBufferDraftEdit, readPlannedBufferPosts, readRecordedBufferDraft } from './buffer-draft-ledger.mjs';
import { readHookPayload } from './hook-payload.mjs';
import { readChatRecords } from '../scripts/chat-log.mjs';
import { readJsonFileSync } from '../lib/json-file.mjs';
import { logEvent } from '../scripts/log.mjs';
import { createMemoryWriteInspector, resolveMemoryDirectory } from '../scripts/memory-check.mjs';
import { isPlainObject } from '../lib/object-fields.mjs';
import { resolveGlissaDataDirectory, resolveRepositoryPath } from '../lib/glissa-paths.mjs';
import { readGlissaConfig } from '../scripts/glissa-config.mjs';

const unreadableHookPayloadReason = 'Write policy denies unreadable hook payload.';
const browseDomainsFileEnvironmentVariable = 'GLISSA_BROWSE_DOMAINS_FILE';
const browseDomainsFileName = 'browse-domains.json';
const calendarAllowFileEnvironmentVariable = 'GLISSA_CALENDAR_ALLOW_FILE';
const calendarAllowFileName = 'calendar-allow.json';
const memoryDirectoryNamesOutsideContactLookup = new Set(['context', 'archive']);
const markdownFileExtension = '.md';
const calendarWrapperEnvironmentVariable = 'GLISSA_CALENDAR_WRAPPER';
const calendarWrapperFilePath = 'scripts/gog-calendar.sh';
const calendarReadTimeoutEnvironmentVariable = 'GLISSA_CALENDAR_READ_TIMEOUT_MS';
const maxCalendarReadTimeoutMs = 20_000;
const calendarReadKillSignal = 'SIGKILL';
const calendarEventEnvelopeKey = 'event';
const calendarReadMaxOutputBytes = 1024 * 1024;
const outboundChatDirection = 'out';
const replyChatRecordKind = 'reply';
const proposalReplyMaxAgeMs = 30 * 60 * 1000;
const bufferPostStateReaderEnvironmentVariable = 'GLISSA_BUFFER_POST_STATE_READER';
const defaultBufferPostStateReaderPath = fileURLToPath(new URL('./buffer-post-state.mjs', import.meta.url));
const bufferPostStateReadTimeoutMs = 15_000;
const runtimeSessionEnvironmentVariable = 'GLISSA_RUNTIME_SESSION';
const dreamSessionEnvironmentVariable = 'GLISSA_DREAM_SESSION';

function resolveBrowseDomainsFilePath(environment) {
  if (environment[browseDomainsFileEnvironmentVariable]) return environment[browseDomainsFileEnvironmentVariable];
  return join(resolveGlissaDataDirectory(environment), browseDomainsFileName);
}

function readBrowseHosts(environment) {
  try {
    const browseDomainsFile = readJsonFileSync(resolveBrowseDomainsFilePath(environment));
    if (!Array.isArray(browseDomainsFile?.hosts)) return new Set();
    return new Set(
      browseDomainsFile.hosts
        .filter((host) => typeof host === 'string' && host.length > 0)
        .map((host) => host.toLowerCase())
    );
  } catch {
    return new Set();
  }
}

function resolveCalendarAllowFilePath(environment) {
  if (environment[calendarAllowFileEnvironmentVariable]) return environment[calendarAllowFileEnvironmentVariable];
  return join(resolveGlissaDataDirectory(environment), calendarAllowFileName);
}

function readAllowedCalendarIds(environment) {
  try {
    const calendarAllowFile = readJsonFileSync(resolveCalendarAllowFilePath(environment));
    if (!Array.isArray(calendarAllowFile?.calendarIds)) return new Set();
    return new Set(
      calendarAllowFile.calendarIds.filter((calendarId) => typeof calendarId === 'string' && calendarId.length > 0)
    );
  } catch {
    return new Set();
  }
}

function readConfiguredAccountAliases() {
  try {
    return readGlissaConfig().accounts.map((account) => account.alias);
  } catch {
    return [];
  }
}

function readEnabledModuleNames() {
  try {
    return readGlissaConfig().modules;
  } catch {
    return [];
  }
}

function listWritableDirectories(environment, dataDirectory) {
  if (environment[runtimeSessionEnvironmentVariable] !== '1') return undefined;
  return [dataDirectory, tmpdir()];
}

function readLiveBufferPostState(environment, postId) {
  const readerPath = environment[bufferPostStateReaderEnvironmentVariable] || defaultBufferPostStateReaderPath;
  try {
    const postStateText = execFileSync(process.execPath, [readerPath, postId], {
      encoding: 'utf8',
      timeout: bufferPostStateReadTimeoutMs,
      killSignal: calendarReadKillSignal,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const postState = JSON.parse(postStateText);
    return isPlainObject(postState) ? postState : null;
  } catch {
    return null;
  }
}

function listContactMarkdownFilePaths(memoryDirectory) {
  return readdirSync(memoryDirectory, { withFileTypes: true }).flatMap((directoryEntry) => {
    const entryPath = join(memoryDirectory, directoryEntry.name);
    if (directoryEntry.isDirectory() && memoryDirectoryNamesOutsideContactLookup.has(directoryEntry.name)) return [];
    if (directoryEntry.isDirectory()) return listContactMarkdownFilePaths(entryPath);
    if (directoryEntry.isFile() && directoryEntry.name.toLowerCase().endsWith(markdownFileExtension)) return [entryPath];
    return [];
  });
}

function readStatedContactText(environment) {
  return listContactMarkdownFilePaths(resolveMemoryDirectory(environment))
    .flatMap((contactFilePath) => readFileSync(contactFilePath, 'utf8').split('\n'))
    .filter(carriesStatedProvenance)
    .join('\n');
}

function resolveCalendarWrapperFilePath(environment) {
  if (environment[calendarWrapperEnvironmentVariable]) return environment[calendarWrapperEnvironmentVariable];
  return resolveRepositoryPath(calendarWrapperFilePath);
}

function resolveCalendarReadTimeoutMs(environment) {
  const requestedTimeoutMs = Number(environment[calendarReadTimeoutEnvironmentVariable]);
  if (Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0 && requestedTimeoutMs < maxCalendarReadTimeoutMs) {
    return requestedTimeoutMs;
  }
  return maxCalendarReadTimeoutMs;
}

function createCalendarEventReadArguments(accountAlias, calendarId, eventId) {
  const accountWords = accountAlias === undefined ? [] : ['--account', accountAlias];
  return [...accountWords, 'calendar', 'event', calendarId, eventId, '--json'];
}

function runCalendarEventRead(environment, accountAlias, calendarId, eventId) {
  return execFileSync(
    resolveCalendarWrapperFilePath(environment),
    createCalendarEventReadArguments(accountAlias, calendarId, eventId),
    {
      timeout: resolveCalendarReadTimeoutMs(environment),
      killSignal: calendarReadKillSignal,
      maxBuffer: calendarReadMaxOutputBytes,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }
  );
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function namesRecurrenceRules(recurrenceField) {
  return (
    Array.isArray(recurrenceField) &&
    recurrenceField.length > 0 &&
    recurrenceField.every((recurrenceRule) => typeof recurrenceRule === 'string')
  );
}

function readEventFromEnvelope(envelopeText) {
  const envelope = JSON.parse(envelopeText);
  if (!isPlainObject(envelope)) return null;
  const envelopeKeys = Object.keys(envelope);
  if (envelopeKeys.length !== 1) return null;
  if (envelopeKeys[0] !== calendarEventEnvelopeKey) return null;
  const event = envelope[calendarEventEnvelopeKey];
  if (!isPlainObject(event)) return null;
  return event;
}

function readNamedEventFromEnvelope(envelopeText, eventId) {
  const event = readEventFromEnvelope(envelopeText);
  if (event === null) return null;
  if (typeof event.id !== 'string' || event.id !== eventId) return null;
  return event;
}

function readRecurrenceFromEventJson(envelopeText, eventId) {
  const event = readNamedEventFromEnvelope(envelopeText, eventId);
  if (event === null) return unreadableEventRecurrence;
  const carriesRecurrence = 'recurrence' in event;
  const carriesRecurringEventId = 'recurringEventId' in event;
  if (carriesRecurrence && carriesRecurringEventId) return unreadableEventRecurrence;
  if (carriesRecurrence && namesRecurrenceRules(event.recurrence)) return seriesMasterEventRecurrence;
  if (carriesRecurrence) return unreadableEventRecurrence;
  if (carriesRecurringEventId && isNonEmptyString(event.recurringEventId)) return seriesOccurrenceEventRecurrence;
  if (carriesRecurringEventId) return unreadableEventRecurrence;
  return plainEventRecurrence;
}

function readCalendarEventRecurrence(environment, accountAlias, calendarId, eventId) {
  try {
    return readRecurrenceFromEventJson(
      runCalendarEventRead(environment, accountAlias, calendarId, eventId),
      eventId
    );
  } catch {
    return unreadableEventRecurrence;
  }
}

function readSummaryFromEventJson(envelopeText, eventId) {
  const event = readNamedEventFromEnvelope(envelopeText, eventId);
  if (event === null) return null;
  if (!isNonEmptyString(event.summary)) return null;
  return event.summary;
}

function readCalendarEventSummary(environment, accountAlias, calendarId, eventId) {
  try {
    return readSummaryFromEventJson(runCalendarEventRead(environment, accountAlias, calendarId, eventId), eventId);
  } catch {
    return null;
  }
}

function isReadableAttendee(attendee) {
  return isPlainObject(attendee) && isNonEmptyString(attendee.email);
}

function readAttendeesFromEventJson(envelopeText, eventId) {
  const event = readNamedEventFromEnvelope(envelopeText, eventId);
  if (event === null) return null;
  if (!('attendees' in event)) return [];
  if (!Array.isArray(event.attendees) || !event.attendees.every(isReadableAttendee)) return null;
  return event.attendees.filter((attendee) => attendee.self !== true).map((attendee) => attendee.email);
}

function readCalendarEventAttendees(environment, accountAlias, calendarId, eventId) {
  try {
    return readAttendeesFromEventJson(
      runCalendarEventRead(environment, accountAlias, calendarId, eventId),
      eventId
    );
  } catch {
    return null;
  }
}

function findLastReplyTextBefore(chatRecords, newestMessageSentAtMs) {
  const lastReplyBeforeNewestMessage = chatRecords.findLast(
    (chatRecord) =>
      chatRecord.direction === outboundChatDirection &&
      chatRecord.kind === replyChatRecordKind &&
      Date.parse(chatRecord.ts) < newestMessageSentAtMs
  );
  if (lastReplyBeforeNewestMessage === undefined) return '';
  if (typeof lastReplyBeforeNewestMessage.text !== 'string') return '';
  return lastReplyBeforeNewestMessage.text;
}

function readLastReplyTextBeforeNewestMessage(newestMessageSentAtMs) {
  if (!Number.isFinite(newestMessageSentAtMs)) return '';
  try {
    const chatRecordsInTheProposalWindow = readChatRecords({
      since: new Date(newestMessageSentAtMs - proposalReplyMaxAgeMs)
    });
    return findLastReplyTextBefore(chatRecordsInTheProposalWindow, newestMessageSentAtMs);
  } catch {
    return '';
  }
}

const deniedCallIsFinal =
  'This denial is final: report it to the operator, take only a route this reason names, and never reissue the call reworded to get the same effect.';

function writeDeny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${reason} ${deniedCallIsFinal}`
    }
  }));
}

async function resolveNavigationHostAddresses(toolName, toolInput, browseHosts) {
  const hostnameToResolve = readNavigationHostnameToResolve(toolName, toolInput, browseHosts);
  if (hostnameToResolve === null) return null;
  try {
    const resolvedAddresses = await lookup(hostnameToResolve, { all: true });
    return resolvedAddresses.map((resolvedAddress) => resolvedAddress.address);
  } catch {
    return null;
  }
}

async function readPayloadOrNull() {
  try {
    return await readHookPayload();
  } catch {
    return null;
  }
}

function hasReadableToolName(payload) {
  return Boolean(payload) && typeof payload.tool_name === 'string' && payload.tool_name.length > 0;
}

function getInputFields(toolInput) {
  if (!isPlainObject(toolInput)) return [];
  return Object.keys(toolInput);
}

function getToolLevelReason(reason) {
  const detailSeparatorIndex = reason.indexOf(':');
  if (detailSeparatorIndex === -1) return reason;
  return `${reason.slice(0, detailSeparatorIndex)}.`;
}

function logDecision(payload, decision) {
  const fields = {
    tool_name: payload.tool_name,
    allow: decision.allow,
    session_id: payload.session_id,
    tool_use_id: payload.tool_use_id,
    input_fields: getInputFields(payload.tool_input)
  };
  if (!decision.allow) fields.reason = getToolLevelReason(decision.reason);
  logEvent('guard', 'decision', fields);
}

function readOperatorTurnWithTheLastReply(transcriptPath) {
  const operatorTurn = readOperatorTurn(transcriptPath);
  return {
    ...operatorTurn,
    lastReplyBeforeNewestMessageText: readLastReplyTextBeforeNewestMessage(operatorTurn.newestMessageSentAtMs)
  };
}

function createOperatorTurnReaderReadingTheTranscriptOnce(transcriptPath) {
  let operatorTurn;
  return () => {
    if (operatorTurn === undefined) operatorTurn = readOperatorTurnWithTheLastReply(transcriptPath);
    return operatorTurn;
  };
}

async function run() {
  const payload = await readPayloadOrNull();
  if (!hasReadableToolName(payload)) {
    logEvent('guard', 'unreadable_payload');
    return writeDeny(unreadableHookPayloadReason);
  }

  const readOperatorTurnOnce = createOperatorTurnReaderReadingTheTranscriptOnce(payload.transcript_path);
  const memoryDirectory = resolveMemoryDirectory(process.env);
  const dataDirectory = resolveGlissaDataDirectory(process.env);
  const browseHosts = readBrowseHosts(process.env);
  const navigationHostAddresses = await resolveNavigationHostAddresses(payload.tool_name, payload.tool_input, browseHosts);
  const decision = decideToolPermission(payload.tool_name, payload.tool_input, {
    transcriptPath: payload.transcript_path,
    agentType: payload.agent_type,
    browseHosts,
    navigationHostAddresses,
    allowedCalendarIds: readAllowedCalendarIds(process.env),
    assetBaseUrl: process.env.GLISSA_ASSET_BASE_URL,
    readPlannedBufferPosts: () => readPlannedBufferPosts(process.env),
    nowMs: Date.now(),
    readRecordedBufferDraft: (postId) => readRecordedBufferDraft(postId, process.env),
    listRecordedBufferDraftsAtSlot: (channelId, dueAtMs) => listRecordedBufferDraftsAtSlot(channelId, dueAtMs, process.env),
    readLiveBufferPostState: (postId) => readLiveBufferPostState(process.env, postId),
    memoryDirectory,
    dataDirectory,
    writableDirectories: listWritableDirectories(process.env, dataDirectory),
    accountAliases: readConfiguredAccountAliases(),
    enabledModuleNames: readEnabledModuleNames(),
    workingDirectory: payload.cwd,
    memoryWriteInspector: createMemoryWriteInspector(memoryDirectory),
    readStatedContactText: () => readStatedContactText(process.env),
    isRuntimeSession: process.env[runtimeSessionEnvironmentVariable] === '1',
    isDreamSession: process.env[dreamSessionEnvironmentVariable] === '1',
    isOperatorStartedTurn: () => readOperatorTurnOnce().startedByOperator,
    isTimerStartedTurn: () => readOperatorTurnOnce().isTimerStartedTurn,
    readTimerCommandName: () => readOperatorTurnOnce().timerCommandName,
    isTranscriptUnreadable: () => readOperatorTurnOnce().isTranscriptUnreadable === true,
    readNewestOperatorMessageText: () => readOperatorTurnOnce().newestMessageText,
    readOperatorExchangeText: () => readOperatorTurnOnce().requestText,
    readLastReplyBeforeNewestMessageText: () => readOperatorTurnOnce().lastReplyBeforeNewestMessageText,
    readCalendarEventRecurrence: (accountAlias, calendarId, eventId) =>
      readCalendarEventRecurrence(process.env, accountAlias, calendarId, eventId),
    readCalendarEventSummary: (accountAlias, calendarId, eventId) =>
      readCalendarEventSummary(process.env, accountAlias, calendarId, eventId),
    readCalendarEventAttendees: (accountAlias, calendarId, eventId) =>
      readCalendarEventAttendees(process.env, accountAlias, calendarId, eventId),
    readRecordedPageHost: () => readRecordedPageHost(),
    judge: judgeBrowseAction
  });
  logDecision(payload, decision);
  if (!decision.allow) return writeDeny(decision.reason);
  if (decision.isUntouchedGlissaDraftEdit === true && isNonEmptyString(payload.tool_use_id)) {
    await markUntouchedBufferDraftEdit(payload.tool_input.postId, payload.tool_use_id, process.env);
  }
}

await run();
