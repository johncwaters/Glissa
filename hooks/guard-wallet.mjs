import path from 'node:path';
import { moneyCommandName } from '../scripts/dispatch-modes.mjs';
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

function readCommandWordLists(commandText) {
  return commandText
    .replace(/\\\n/g, '')
    .split(/[;&|\n()`]+/)
    .map((segment) => segment.replace(/["'\\$]/g, '').trim().split(/\s+/).map((word) => path.posix.basename(word)));
}

function runsScript(wordLists, scriptWords) {
  const isRunnerOrScript = (words) => words.includes('node') || words.includes('glissa') || scriptWords.some((scriptWord) => words.includes(scriptWord));
  return wordLists.some((words, listIndex) => {
    const joinedWords = [...words, ...(wordLists[listIndex + 1] ?? [])];
    return isRunnerOrScript(words) && (joinedWords.includes('node') || joinedWords.includes('glissa')) && scriptWords.every((scriptWord) => joinedWords.includes(scriptWord));
  });
}

export function decideWalletCommand({ toolName, expandedCommandText, context }) {
  const walletTokenMarker = walletTokenMarkers.find((marker) => expandedCommandText.includes(marker));
  if (walletTokenMarker !== undefined) {
    return denyWithReason(
      `Write policy denies ${toolName}: the command names ${walletTokenMarker}, and only the guarded Wallet MCP read tools and glissa script money.mjs use the Wallet token.`
    );
  }
  const wordLists = readCommandWordLists(expandedCommandText);
  const cannotTellReason = `Write policy denies ${toolName}: the guard cannot tell who started this turn, and money figures stay out of turns that read mail.`;
  if (runsScript(wordLists, ['travel.mjs', 'uber'])) {
    return decideOperatorStartedTurn(context, cannotTellReason, `Write policy denies ${toolName}: glissa script travel.mjs uber runs only in a turn the operator started, because it reads the session transcript outside the sandbox.`);
  }
  if (context.readTimerCommandName?.() === moneyCommandName || !runsScript(wordLists, [moneyScriptBasename])) return { allow: true };
  return decideOperatorStartedTurn(
    context,
    cannotTellReason,
    `Write policy denies ${toolName}: glissa script money.mjs runs only in a turn the operator started or the money check, because other timer turns read untrusted mail.`
  );
}
