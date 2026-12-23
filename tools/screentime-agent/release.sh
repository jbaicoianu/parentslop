#!/bin/bash
# Signs the agent so computers will accept it as an automatic update. Run after changing
# parentslop-screentime, then commit it together with parentslop-screentime.sig and deploy.
#
#   tools/screentime-agent/release.sh           bump VERSION if needed and sign
#   tools/screentime-agent/release.sh --check   is the signature current? (deploy.sh and the tests run this)
#
# The private key is made on first use and stays on this machine, outside the repo. It is what lets someone
# run code as root on the family computers, so never commit it or put it on the server. If it's lost, delete
# release-signers, run this again (makes a new key), and re-run install.sh by hand on each computer.
set -euo pipefail
KEY="${PARENTSLOP_AGENT_KEY:-$HOME/.config/parentslop/agent-release-key}"
cd "$(dirname "${BASH_SOURCE[0]}")"
AGENT=parentslop-screentime
ID=parentslop-release

check() { ssh-keygen -Y verify -f release-signers -I "$ID" -n "$AGENT" -s "$AGENT.sig" < "$AGENT" >/dev/null 2>&1; }
version() { sed -n 's/^VERSION = "\([0-9]\+\)"$/\1/p'; }

if check; then echo "$AGENT version $(version < $AGENT): signature OK"; exit 0; fi
if [ "${1:-}" = "--check" ]; then
  echo "error: $AGENT changed since it was signed. Run tools/screentime-agent/release.sh and commit the result." >&2
  exit 1
fi

if [ ! -f "$KEY" ]; then
  [ ! -f release-signers ] || { echo "error: no signing key at $KEY (see the notes at the top of this script)" >&2; exit 1; }
  mkdir -p -m 700 "$(dirname "$KEY")"
  ssh-keygen -q -t ed25519 -N "" -C "$ID" -f "$KEY"
  echo "Made a signing key: $KEY (back it up somewhere private)"
fi
[ -f release-signers ] || echo "$ID namespaces=\"$AGENT\" $(cut -d' ' -f1,2 "$KEY.pub")" > release-signers

# Computers only install a higher version than the one they run.
now=$(version < $AGENT)
last=$(git show "HEAD:./$AGENT" 2>/dev/null | version || true)
if [ "$now" -le "${last:-0}" ]; then
  now=$((last + 1))
  sed -i "s/^VERSION = \".*\"\$/VERSION = \"$now\"/" "$AGENT"
fi
rm -f "$AGENT.sig"
ssh-keygen -q -Y sign -f "$KEY" -n "$AGENT" "$AGENT"
check || { echo "error: signed, but release-signers doesn't match this key" >&2; rm -f "$AGENT.sig"; exit 1; }
echo "Signed $AGENT version $now"
