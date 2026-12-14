#!/usr/bin/env bash
set -eu
walletHeaderFile="${HOME}/.config/glissa/wallet-headers.txt"
if [ ! -f "$walletHeaderFile" ]; then
  echo "Refusing to start: $walletHeaderFile is missing, run scripts/setup-wallet.sh in a terminal" >&2
  exit 1
fi
walletHeaderFileMode="$(stat -c %a "$walletHeaderFile")"
if [ "$((8#$walletHeaderFileMode & 8#077))" -ne 0 ]; then
  echo "Refusing to use $walletHeaderFile: mode $walletHeaderFileMode is readable beyond the owner, run chmod 600 on it" >&2
  exit 1
fi
if ! command -v mcp-remote >/dev/null 2>&1; then
  echo "Refusing to start: mcp-remote is not on PATH ($PATH), converge dotfiles, whose npm globals list installs it" >&2
  exit 1
fi
walletStatus="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X POST -H "@$walletHeaderFile" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"glissa","version":"1.0.0"}}}' https://mcp.wallet.budgetbakers.com || true)"
if [ "$walletStatus" = 401 ]; then
  echo 'wallet-mcp: Wallet refused the saved token, run scripts/setup-wallet.sh with a new one in a terminal' >&2
  exit 1
fi
exec mcp-remote 'https://mcp.wallet.budgetbakers.com' --transport http-only --header-file "$walletHeaderFile"
