import { dreamCommandName } from '../scripts/dispatch-modes.mjs';
import { denyWithReason } from './guard-decision.mjs';

const gmailReadOnlyTools = new Set(['get_draft', 'list_drafts', 'get_message', 'get_thread', 'search_threads', 'list_labels']);
const profileScriptPattern = /\bprofile\.mjs\b/;
const profileExpirePattern = /\bexpire\b/;
const profileForbiddenFlagPattern = /(?:^|\s)--(?:dir|today)(?:=|\s|$)/;
const profileForbiddenEnvPattern = /\b(?:glissa_profile_dir|glissa_data_dir|glissa_runtime_session|glissa_dream_session)\s*=/;

function readDreamFenceReason(context) {
  if (context.isDreamSession === true) return 'the overnight dream run';
  if (context.readTimerCommandName?.() === dreamCommandName) return 'the overnight dream run';
  if (context.isRuntimeSession === true && context.isTranscriptUnreadable?.() === true) {
    return 'an unreadable session transcript (failing closed against an active dream run)';
  }
  return null;
}

export function denyDreamExternalWrite(toolName, context) {
  const fenceReason = readDreamFenceReason(context);
  if (fenceReason === null) return null;
  return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} is strictly read-only on external services.`);
}

export function denyDreamGmailWrite(actionName, toolName, context) {
  if (gmailReadOnlyTools.has(actionName)) return null;
  return denyDreamExternalWrite(toolName, context);
}

export function denyDreamMemoryFileWrite(toolName, context) {
  const fenceReason = readDreamFenceReason(context);
  if (fenceReason === null) return null;
  return denyWithReason(
    `Write policy denies ${toolName}: ${fenceReason} never writes memory/ directly; archive obsolete entries through node scripts/profile.mjs archive --stdin.`
  );
}

export function decideProfileCommand(toolName, expandedCommandText, context) {
  const unquotedCommand = expandedCommandText.replace(/["'\\]/g, '');
  if (!profileScriptPattern.test(unquotedCommand)) return { allow: true };
  if (context.isRuntimeSession !== true && readDreamFenceReason(context) === null) return { allow: true };
  if (profileExpirePattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: profile.mjs expire runs only from the daily housekeep timer, never from a session.`);
  }
  if (profileForbiddenFlagPattern.test(unquotedCommand) || profileForbiddenEnvPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: runtime sessions may not pass --dir, --today, or GLISSA_* overrides to profile.mjs.`);
  }
  return { allow: true };
}
