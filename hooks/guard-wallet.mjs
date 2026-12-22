import os from 'node:os';
import path from 'node:path';
import { moneyCommandName } from '../scripts/dispatch-modes.mjs';
import { getMoneyLedgerFilePath } from '../scripts/glissa-state-directory.mjs';
import { asFieldMap, decideOperatorStartedTurn, deny, denyWithReason } from './guard-decision.mjs';

const walletTokenMarkers = ['wallet-headers', 'budgetbakers'];
const walletReaderAgentType = 'glissa:money-reader';
const walletFullAccountNumberField = 'revealBankAccountNumber';
const walletReadTools = new Set([
  'get_client_profile',
  'get_accounts',
  'get_records',
  'get_records_aggregation',
  'get_budgets',
  'get_categories',
  'get_labels',
  'get_entity'
]);
const moneyScriptBasename = 'money.mjs';
const moneyLedgerMarkers = ['money/ledger', 'glissa_state_dir', 'xdg_state_home'];
const homePrefixPattern = /^(?:~[^/]*|\$\{?home\}?)(?=\/|$)/;
const bracesWithoutExpansionPattern = /\{[^},]*\}/g;
const directoryChangeCommands = new Set(['cd', 'pushd']);
const recursiveProgramNames = new Set(['find', 'fd', 'fdfind', 'rg', 'ag', 'tree', 'tar', 'rsync', 'zip', '7z']);
const programsThatReadRecursivelyWithAFlag = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'diff', 'cp', 'scp', 'ls']);
const recursiveFlagPattern = /^(?:-[a-z]*[ra][a-z]*|--recursive|--archive)$/;
const reachInside = 'inside';
const reachAncestor = 'ancestor';
const reachNone = 'none';

export function decideWalletReadTool(actionName, toolName, toolInput, context) {
  if (!walletReadTools.has(actionName)) return deny(toolName);
  if (context.agentType !== walletReaderAgentType) {
    return denyWithReason(`Write policy denies ${toolName}: only the ${walletReaderAgentType} agent reads Wallet; ask it the money question.`);
  }
  if (walletFullAccountNumberField in asFieldMap(toolInput)) {
    return denyWithReason(`Write policy denies ${toolName}: full bank account numbers are never read.`);
  }
  return decideOperatorStartedTurn(
    context,
    `Write policy denies ${toolName}: the guard cannot tell who started this turn.`,
    `Write policy denies ${toolName}: Wallet is read only in a turn the operator started.`
  );
}

function splitPath(absolutePath) {
  return absolutePath.split('/').filter((pathComponent) => pathComponent.length > 0);
}

function resolveCommandPaths(shellWords, workingDirectory, homeDirectory) {
  const baseDirectories = [workingDirectory];
  const resolvedPaths = [];
  shellWords.forEach((shellWord, wordIndex) => {
    if (shellWord.length === 0 || shellWord.startsWith('-')) return;
    const wordPath = shellWord.replace(homePrefixPattern, homeDirectory);
    const wordPaths = [...new Set(baseDirectories.map((baseDirectory) => path.posix.resolve(baseDirectory, wordPath)))];
    resolvedPaths.push(...wordPaths);
    if (directoryChangeCommands.has(shellWords[wordIndex - 1])) baseDirectories.splice(0, baseDirectories.length, ...wordPaths, workingDirectory);
  });
  return resolvedPaths.map(splitPath);
}

function readReach(candidateComponents, directoryComponents, doesPathComponentMatch) {
  const doubleStarIndex = candidateComponents.findIndex((pathComponent) => pathComponent.includes('**'));
  const comparedComponents = doubleStarIndex === -1 ? candidateComponents : candidateComponents.slice(0, doubleStarIndex);
  const isOnTheSamePath = comparedComponents
    .slice(0, directoryComponents.length)
    .every((pathComponent, componentIndex) => doesPathComponentMatch(pathComponent, directoryComponents[componentIndex]));
  if (!isOnTheSamePath) return reachNone;
  if (doubleStarIndex !== -1 || comparedComponents.length >= directoryComponents.length) return reachInside;
  return reachAncestor;
}

function readsRecursively(shellWords) {
  const programNames = shellWords.map((shellWord) => path.posix.basename(shellWord));
  if (programNames.some((programName) => recursiveProgramNames.has(programName))) return true;
  return programNames.some((programName) => programsThatReadRecursivelyWithAFlag.has(programName)) && shellWords.some((shellWord) => recursiveFlagPattern.test(shellWord));
}

function reachesDirectory({ commandPaths, directory, isRecursive, doesPathComponentMatch }) {
  const directoryComponents = splitPath(directory.toLowerCase());
  return commandPaths.some((pathComponents) => {
    const reach = readReach(pathComponents, directoryComponents, doesPathComponentMatch);
    return reach === reachInside || (isRecursive && reach === reachAncestor);
  });
}

function reachesSessionTranscript({ commandPaths, homeDirectory, isRecursive, doesPathComponentMatch }) {
  const projectsComponents = splitPath(`${homeDirectory}/.claude/projects`);
  return commandPaths.some((pathComponents) => {
    const reach = readReach(pathComponents, projectsComponents, doesPathComponentMatch);
    if (reach !== reachInside) return isRecursive && reach === reachAncestor;
    if (pathComponents.length < projectsComponents.length + 2) return true;
    return pathComponents.length === projectsComponents.length + 2 && /jsonl$|[*?\]}]/.test(pathComponents.at(-1));
  });
}

function namesMoneyScript(shellWords, doesPathComponentMatch) {
  return shellWords
    .map((shellWord) => path.posix.basename(shellWord).replace(bracesWithoutExpansionPattern, 'x'))
    .some((wordBasename) => !/^\*+$/.test(wordBasename) && doesPathComponentMatch(wordBasename, moneyScriptBasename));
}

export function decideWalletCommand({ toolName, shellWords, doesPathComponentMatch, context }) {
  const walletTokenMarker = walletTokenMarkers.find((marker) => shellWords.some((shellWord) => shellWord.includes(marker)));
  if (walletTokenMarker !== undefined) {
    return denyWithReason(
      `Write policy denies ${toolName}: the command names ${walletTokenMarker}, and only the guarded Wallet MCP read tools and scripts/money.mjs use the Wallet token.`
    );
  }
  const homeDirectory = os.homedir().toLowerCase();
  const commandPaths = resolveCommandPaths(shellWords, (context.workingDirectory ?? process.cwd()).toLowerCase(), homeDirectory);
  const isRecursive = readsRecursively(shellWords);
  const moneyDirectory = context.moneyDirectory ?? path.dirname(getMoneyLedgerFilePath());
  if (
    shellWords.some((shellWord) => moneyLedgerMarkers.some((marker) => shellWord.includes(marker)))
    || reachesDirectory({ commandPaths, directory: moneyDirectory, isRecursive, doesPathComponentMatch })
  ) {
    return denyWithReason(`Write policy denies ${toolName}: the command reaches the money file, which only scripts/money.mjs opens.`);
  }
  if (context.readTimerCommandName?.() === moneyCommandName) return { allow: true };
  if (context.isTimerStartedTurn?.() === true && reachesSessionTranscript({ commandPaths, homeDirectory, isRecursive, doesPathComponentMatch })) {
    return denyWithReason(`Write policy denies ${toolName}: the command reaches session transcripts, which hold money figures, in a turn that reads untrusted mail.`);
  }
  if (!namesMoneyScript(shellWords, doesPathComponentMatch)) return { allow: true };
  return decideOperatorStartedTurn(
    context,
    `Write policy denies ${toolName}: the guard cannot tell who started this turn, and money figures stay out of turns that read mail.`,
    `Write policy denies ${toolName}: scripts/money.mjs runs only in a turn the operator started or the money check, because other timer turns read untrusted mail.`
  );
}
