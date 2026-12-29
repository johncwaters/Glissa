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
const glissaEnvironmentReferencePattern = /\bglissa_[a-z0-9_]+\b/;
const clearEnvironmentInvocationPattern = /(?:^|[\s;&|])env\s+[^;&|\n]*-(?:[a-z]*i|-ignore-environment)\b/;
const dreamForbiddenScriptPattern = /\b(?:content|xpost|money|dispatch|chat-log|watch)\.mjs\b/;
const cdToContextPattern = /\bcd\s+[^\n;&|]*\bcontext\b/;
const shellTokenSplitPattern = /[\s<>;|&()=]+/;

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

function readConfiguredChatDirectories() {
  const customDirectory = process.env.GLISSA_CHAT_LOG_DIR;
  if (!customDirectory) return [];
  const directories = new Set([path.resolve(customDirectory).toLowerCase()]);
  try {
    directories.add(fs.realpathSync(customDirectory).toLowerCase());
  } catch {
    return [...directories];
  }
  return [...directories];
}

function isDreamChatToken(rawToken, configuredChatDirectories) {
  if (!rawToken) return false;
  const normalizedToken = rawToken.includes('/') ? path.posix.normalize(rawToken) : rawToken;
  if (/(?:^|\/)context\/chat(?:\/|$)/.test(normalizedToken)) return true;
  const memoryContextIndex = normalizedToken.lastIndexOf('memory/context/');
  const isSafeMemoryContextGlob = !/[{},$`]/.test(rawToken)
    && !/(?:^|\/)\.\.(?:\/|$)/.test(rawToken)
    && /^(?:\/?(?:[^/*?[\]{},$`\s]+\/)*)memory\/context\/[^/\s{},$`]+$/.test(normalizedToken)
    && (memoryContextIndex <= 0 || !/(?:^|\/)context\//.test(normalizedToken.slice(0, memoryContextIndex)));
  if (/(?:^|\/)context\/[^/\s]*[*?[]/.test(normalizedToken) && !isSafeMemoryContextGlob) return true;
  return configuredChatDirectories.some((chatDirectory) => normalizedToken === chatDirectory || normalizedToken.startsWith(`${chatDirectory}/`));
}

function mentionsDreamChatPath(unquotedCommand) {
  const configuredChatDirectories = readConfiguredChatDirectories();
  const tokens = unquotedCommand.split(shellTokenSplitPattern).filter(Boolean);
  if (tokens.some((token) => isDreamChatToken(token, configuredChatDirectories))) return true;
  if (cdToContextPattern.test(unquotedCommand) && (/\bchat(?:\/|\b)/.test(unquotedCommand) || /[*?[]/.test(unquotedCommand))) return true;
  return false;
}

function decideDreamBashRestrictions(toolName, unquotedCommand, context) {
  const fenceReason = readDreamFenceReason(context);
  if (fenceReason === null) return { allow: true };
  if (glissaEnvironmentReferencePattern.test(unquotedCommand) || clearEnvironmentInvocationPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} may not reference, override, or clear GLISSA_* environment variables.`);
  }
  if (dreamForbiddenScriptPattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} may not run content.mjs, xpost.mjs, money.mjs, dispatch.mjs, chat-log.mjs, or watch.mjs.`);
  }
  if (mentionsDreamChatPath(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: ${fenceReason} receives inbound chat only from SessionStart and never reads context/chat directly.`);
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
  if (profileForbiddenFlagPattern.test(unquotedCommand) || glissaEnvironmentReferencePattern.test(unquotedCommand)) {
    return denyWithReason(`Write policy denies ${toolName}: runtime sessions may not pass --dir, --today, or GLISSA_* overrides to profile.mjs.`);
  }
  return { allow: true };
}
