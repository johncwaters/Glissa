export function readSavedHold(savedHold) {
  if (typeof savedHold?.until !== 'string' || typeof savedHold.reason !== 'string') return null
  return { until: savedHold.until, reason: savedHold.reason, isAlerted: savedHold.isAlerted === true }
}

export function isHoldActive(hold, nowMs) {
  return nowMs < Date.parse(hold?.until ?? '')
}
