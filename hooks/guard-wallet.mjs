import os from 'node:os';
import path from 'node:path';
import { moneyCommandName } from '../scripts/dispatch-modes.mjs';
import { getMoneyLedgerFilePath } from '../lib/glissa-paths.mjs';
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
const moneyLedgerMarkers = ['money/ledger', 'money/purchases', 'glissa_state_dir', 'xdg_state_home'];
const homePrefixPattern = /^(?:~[^/]*|\$\{?home\}?)(?=\/|$)/;
const directoryChangeCommands = new Set(['cd', 'pushd']);
const recursiveProgramNames = new Set(['find', 'fd', 'fdfind', 'rg', 'ag', 'tree', 'tar', 'rsync', 'zip', '7z']);
const programsThatReadRecursivelyWithAFlag = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'diff', 'cp', 'scp', 'ls']);
const programsThatCopyRecursivelyWithAnArchiveFlag = new Set(['cp', 'scp']);
const recursiveFlagPattern = /^(?:-[a-z]*r[a-z]*|--recursive)$/;
const archiveFlagPattern = /^(?:-[a-z]*a[a-z]*|--archive)$/;
const wildcardThatExcludesOnlyPunctuationPattern = /^\[\^[^\]\w-]*\]\*+$/;
const slashAfterQuotedCallPattern = /(?<=\w\([^()]*\))\/(?=[\s;|&()<>]|$)/g;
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
  const namesProgramWithFlag = (programs, flagPattern) =>
    programNames.some((programName) => programs.has(programName)) && shellWords.some((shellWord) => flagPattern.test(shellWord));
  return namesProgramWithFlag(programsThatReadRecursivelyWithAFlag, recursiveFlagPattern)
    || namesProgramWithFlag(programsThatCopyRecursivelyWithAnArchiveFlag, archiveFlagPattern);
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

function advanceMatchedLengths(matchedLengths, character, name) {
  const nextLengths = new Set();
  for (const matchedLength of matchedLengths) {
    if (character === '?' || character === name[matchedLength]) nextLengths.add(matchedLength + 1);
    if (character !== '*') continue;
    const longestLength = matchedLength === 0 ? name.length - 1 : name.length;
    for (let length = matchedLength; length <= longestLength; length += 1) nextLengths.add(length);
  }
  return nextLengths;
}

function addOneMoreCharacter(targetLengths, sourceLengths) {
  for (const matchedLength of [...sourceLengths]) targetLengths.add(matchedLength + 1);
}

function canUnpairedBracePiecesSpell(shellWord, name) {
  const lengthsBeforePiece = new Set([0]);
  const lengthsBeforeBracket = new Set();
  let matchedLengths = new Set([0]);
  let previousCharacter = '';
  let isRange = false;
  for (const character of `${shellWord},`) {
    if (character === '.' && previousCharacter === '.') isRange = true;
    previousCharacter = character;
    if (/[{},]/.test(character)) {
      if (isRange) addOneMoreCharacter(lengthsBeforePiece, lengthsBeforePiece);
      for (const matchedLength of matchedLengths) lengthsBeforePiece.add(matchedLength);
      matchedLengths = new Set(lengthsBeforePiece);
      isRange = false;
      continue;
    }
    if (character === '/') {
      matchedLengths = new Set([0]);
      continue;
    }
    if (character === '[') matchedLengths.forEach((matchedLength) => lengthsBeforeBracket.add(matchedLength));
    matchedLengths = advanceMatchedLengths(matchedLengths, character, name);
    if (character === ']') addOneMoreCharacter(matchedLengths, lengthsBeforeBracket);
  }
  return lengthsBeforePiece.has(name.length);
}

function namesMoneyScript(shellWords, doesPathComponentMatch) {
  return shellWords.some((shellWord) => {
    if (wildcardThatExcludesOnlyPunctuationPattern.test(shellWord)) return false;
    if (/[{}]/.test(shellWord)) return canUnpairedBracePiecesSpell(shellWord, moneyScriptBasename);
    const wordBasename = path.posix.basename(shellWord);
    return !/^\*+$/.test(wordBasename) && doesPathComponentMatch(wordBasename, moneyScriptBasename);
  });
}

export function decideWalletCommand({ toolName, expandedCommandText, shellWordBoundaryPattern, doesPathComponentMatch, context }) {
  const shellWords = expandedCommandText.replace(slashAfterQuotedCallPattern, '').split(shellWordBoundaryPattern);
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
