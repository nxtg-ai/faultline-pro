#!/bin/sh
# Runs as root only long enough to hand the ledger directory to the app user,
# then drops privileges. A Fly volume mounted at /var/log/faultline arrives
# owned by root, which hides the chown the image did at build time
# (docs/ledger-volume.md).
set -e

# The service starts only on the Node line it is tested on, from this version up.
NODE_LEAST=22.24.0
node -e '
  const [major, minor, patch] = process.versions.node.split(".").map((n) => parseInt(n, 10));
  const [M, m, p] = process.argv[1].split(".").map(Number);
  if (major === M && (minor > m || (minor === m && patch >= p))) process.exit(0);
  console.error(`This service needs Node ${M}, ${M}.${m}.${p} or later. This is Node ${process.versions.node}. It does not start.`);
  process.exit(1);
' "$NODE_LEAST"
echo "node $(node -p process.versions.node)"
if [ "$1" = check-node ]; then exit 0; fi

LEDGER_DIR=/var/log/faultline
mkdir -p "$LEDGER_DIR"
chown faultline:faultline "$LEDGER_DIR"
exec su-exec faultline "$@"
