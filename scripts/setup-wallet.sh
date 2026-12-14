#!/usr/bin/env bash
set -euo pipefail

configurationDirectory="${GLISSA_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/glissa}"
walletHeaderFile="${HOME}/.config/glissa/wallet-headers.txt"
candidateHeaderFile=""

setupMessage() {
  echo "setup: $1"
}

removeCandidateHeaderFile() {
  [ -z "$candidateHeaderFile" ] || rm -f "$candidateHeaderFile"
}
trap removeCandidateHeaderFile EXIT

resolveInstalledGlissaConfigModule() {
  local installedGlissaCommand
  installedGlissaCommand="$(command -v glissa)" || { echo "setup: glissa is not on PATH, run glissa deploy from a checkout first" >&2; exit 1; }
  echo "$(dirname "$(dirname "$(readlink -f "$installedGlissaCommand")")")/scripts/glissa-config.mjs"
}

requireInstalledGlissaKnowsWallet() {
  INSTALLED_GLISSA_CONFIG_MODULE="$1" node --input-type=module -e "const { knownModuleNames } = await import(process.env.INSTALLED_GLISSA_CONFIG_MODULE); process.exit(knownModuleNames.includes('wallet') ? 0 : 1)" \
    || { echo "setup: the installed glissa predates the wallet module, run glissa deploy from a checkout first" >&2; exit 1; }
}

readWalletToken() {
  walletToken="${WALLET_API_TOKEN:-}"
  unset WALLET_API_TOKEN
  [ -z "$walletToken" ] || return 0
  echo "Create an MCP token with read scopes only in Wallet's settings." >&2
  IFS= read -rs -p 'Wallet API token: ' walletToken
  printf '\n' >&2
  [ -n "$walletToken" ] || { echo "setup: the token cannot be empty" >&2; exit 1; }
}

refuseTokenWithWriteScope() {
  node --input-type=module -e "$walletScopeCheck" <<<"$walletToken"
}

walletScopeCheck="$(cat <<'NODE'
import { readFileSync } from 'node:fs'

const walletToken = readFileSync(0, 'utf8').trim()

function refuse(reason) {
  console.error(`setup: ${reason}; nothing was written`)
  process.exit(1)
}

async function callWallet(method, params, requestId, sessionId) {
  const response = await fetch('https://mcp.wallet.budgetbakers.com', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${walletToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(requestId === undefined ? {} : { id: requestId }) }),
  })
  if (!response.ok) refuse(`Wallet refused the token with status ${response.status}`)
  const responseText = await response.text()
  const eventText = responseText.split('\n').filter((line) => line.startsWith('data:')).at(-1)?.slice('data:'.length)
  const messageText = (eventText ?? responseText).trim()
  return { sessionId: response.headers.get('mcp-session-id'), result: messageText ? JSON.parse(messageText).result : undefined }
}

async function readGrantedScopes() {
  const { sessionId } = await callWallet('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'glissa-setup', version: '1.0.0' } }, 1)
  await callWallet('notifications/initialized', {}, undefined, sessionId)
  const { result } = await callWallet('tools/call', { name: 'get_client_profile', arguments: {} }, 2, sessionId)
  const profile = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? '{}')
  return profile.grantedScopes
}

function readExpiryDate() {
  try {
    const { exp } = JSON.parse(Buffer.from(walletToken.split('.')[1], 'base64url').toString('utf8'))
    return new Date(exp * 1000).toISOString().slice(0, 10)
  } catch {
    return 'an unknown date'
  }
}

const grantedScopes = await readGrantedScopes().catch((error) => refuse(`the scope check failed (${error.name})`))
if (!Array.isArray(grantedScopes) || grantedScopes.length === 0) refuse('Wallet did not report the scopes this token carries')
const nonReadScopes = grantedScopes.filter((scope) => typeof scope !== 'string' || !scope.endsWith('.read'))
if (nonReadScopes.length > 0) refuse(`the token carries non-read scopes ${nonReadScopes.join(', ')}, make one with read scopes only`)
console.log(`setup: the token carries read scopes only and expires ${readExpiryDate()}`)
NODE
)"

writeHeaderFile() {
  mkdir -p "$(dirname "$walletHeaderFile")"
  candidateHeaderFile="$(umask 077 && mktemp "$(dirname "$walletHeaderFile")/.wallet-candidate.XXXXXX")"
  printf 'Authorization: Bearer %s\n' "$walletToken" > "$candidateHeaderFile"
  mv "$candidateHeaderFile" "$walletHeaderFile"
  candidateHeaderFile=""
  setupMessage "wrote $walletHeaderFile at mode 600"
}

enableWalletModule() {
  node --input-type=module - "$1" "$configurationDirectory/config.json" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs'
const [glissaConfigModulePath, configFilePath] = process.argv.slice(2)
const { findConfigProblems } = await import(glissaConfigModulePath)
const config = JSON.parse(readFileSync(configFilePath, 'utf8'))
const modules = Array.isArray(config.modules) ? config.modules : []
if (modules.includes('wallet')) {
  console.log('setup: the wallet module was already on')
  process.exit(0)
}
const updatedConfig = { ...config, modules: [...modules, 'wallet'] }
const problems = findConfigProblems(updatedConfig)
if (problems.length > 0) {
  console.error(`setup: config would be invalid: ${problems.join('; ')}`)
  process.exit(1)
}
writeFileSync(configFilePath, `${JSON.stringify(updatedConfig, null, 2)}\n`)
console.log(`setup: turned the wallet module on in ${configFilePath}`)
NODE
}

[ -f "$configurationDirectory/config.json" ] || { echo "setup: $configurationDirectory/config.json is missing, run glissa init first" >&2; exit 1; }
command -v mcp-remote >/dev/null 2>&1 || { echo "setup: mcp-remote is not on PATH, converge dotfiles, whose npm globals list installs it" >&2; exit 1; }
installedGlissaConfigModule="$(resolveInstalledGlissaConfigModule)"
requireInstalledGlissaKnowsWallet "$installedGlissaConfigModule"
readWalletToken
refuseTokenWithWriteScope
writeHeaderFile
enableWalletModule "$installedGlissaConfigModule"
systemctl --user restart glissa.service
setupMessage "restarted glissa.service; the wallet_read server starts with the next session"
