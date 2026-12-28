import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dreamCommandName } from '../scripts/dispatch-modes.mjs';
import { isLexicallyAndReallyInsideDirectory, isLexicallyInsideMemory } from '../scripts/memory-check.mjs';
import { denyWithReason } from './guard-decision.mjs';

const gmailReadOnlyTools = new Set(['get_draft', 'list_drafts', 'get_message', 'get_thread', 'search_threads', 'list_labels']);
const profileScriptPattern = /\bprofile\.mjs\b/;
const profileExpirePattern = /\bexpire\b/;
const profileForbiddenFlagPattern = /(?:^|\s)--(?:dir|today)(?:=|\s|$)/;
const profileForbiddenEnvPattern = /\b(?:glissa_profile_dir|glissa_data_dir|glissa_runtime_session|glissa_dream_session|glissa_chat_log_dir)\s*=/;
const dreamForbiddenScriptPattern = /\b(?:content|xpost|money|dispatch)\.mjs\b/;
const dreamChatPathPattern = /(?:^|[\s/'"=])context\/chat(?:\/|$|[\s'"`;|&)])/;

function readDreamFenceReason(context) {
  if (context.isDreamSession === true) return 'the overnight dream run';
  if (context.readTimerCommandName?.() === dreamCommandName) return 'the overnight dream run';
  if (context.isRuntimeSession === true && context.isTranscriptUnreadable?.() === true) {
    return 'an unreadable session transcript (failing closed against an active dream run)';
  }
  return null;
}

function isRegularOrAbsentFile(filePath) {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function isLexicallyInsideDirectory(directoryPath, targetPath) {
  const relativePath = path.relative(path.resolve(directoryPath), path.resolve(targetPath));
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

function isAllowedDreamDataFile(resolvedPath, dataDirectory) {
  const contextDirectory = path.resolve(dataDirectory, 'context');
  const allowedContextFiles = [path.join(contextDirectory, 'situation.md'), path.join(contextDirectory, 'dream.md')];
  if (allowedContextFiles.includes(resolvedPath)) {
    return isRegularOrAbsentFile(resolvedPath) && isLexicallyAndReallyInsideDirectory(contextDirectory, resolvedPath);
  }
  return isLexicallyAndReallyInsideDirectory(path.resolve(dataDirectory, '.scratch'), resolvedPath);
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

export function denyDreamFileWrite(toolName, absoluteFilePath, dataDirectory, memoryDirectory, context) {
  const resolvedPath = path.resolve(absoluteFilePath);
  const isMemoryTarget = isLexicallyInsideMemory(memoryDirectory, resolvedPath);
  if (!isMemoryTarget) {
    const isInsideDataDirectory = isLexicallyInsideDirectory(dataDirectory, resolvedPath);
    if (isInsideDataDirectory && isAllowedDreamDataFile(resolvedPath, dataDirectory)) return null;
    if (!isInsideDataDirectory && isLexicallyAndReallyInsideDirectory(os.tmpdir(), resolvedPath)) return null;
  }
  const fenceReason = readDreamFenceReason(context);
  if (fenceReason === null) return null;
  if (isMemoryTarget) {
    return denyWithReason(
      `Write policy denies ${toolName}: ${fenceReason} never writes memory/ directly; archive obsolete entries through node scripts/profile.mjs archive --stdin.`
    );
  }
  return denyWithReason(
    `Write policy denies ${toolName}: ${fenceReason} writes only context/situation.md, context/dream.md, and scratch files.`
  );
}

function decideDreamBashRestrictions(toolName, unquotedCommand, context) {
  const fenceReason = readDreamFenceReason(context);
  if (fenceReason === null) return { allow: true };
  if (profileForbiddenEnvPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} may not override GLISSA_* session or directory variables.`);
  }
  if (dreamForbiddenScriptPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} may not run content.mjs, xpost.mjs, money.mjs, or dispatch.mjs.`);
  }
  if (dreamChatPathPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} reads chat only through node scripts/chat-log.mjs recent --since 14d --direction in.`);
  }
  return { allow: true };
}

export function decideProfileCommand(toolName, expandedCommandText, context) {
  const unquotedCommand = expandedCommandText.replace(/["'\\]/g, '');
  const dreamBashDecision = decideDreamBashRestrictions(toolName, unquotedCommand, context);
  if (!dreamBashDecision.allow) return dreamBashDecision;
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
