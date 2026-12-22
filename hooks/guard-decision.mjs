export const unreadablePayloadReason = 'guard could not read the tool payload';

export function deny(toolName) {
  return { allow: false, reason: `Write policy denies ${toolName}.` };
}

export function denyWithReason(reason) {
  return { allow: false, reason };
}

export function decideOperatorStartedTurn(context, reasonWhenTheGuardCannotTell, reasonWhenTheOperatorDidNotStartTheTurn) {
  if (typeof context.isOperatorStartedTurn !== 'function') return denyWithReason(reasonWhenTheGuardCannotTell);
  if (context.isOperatorStartedTurn(context.transcriptPath) === true) return { allow: true };
  return denyWithReason(reasonWhenTheOperatorDidNotStartTheTurn);
}

export function asFieldMap(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return {};
  return toolInput;
}
