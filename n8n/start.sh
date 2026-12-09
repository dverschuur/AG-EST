#!/bin/sh
set -eu

: "${N8N_ENCRYPTION_KEY:?Configura N8N_ENCRYPTION_KEY}"
export N8N_USER_FOLDER="$(mktemp -d)"
export N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true

n8n import:workflow --separate --input=/app/n8n/workflows
n8n publish:workflow --id=AGESTRealV1
n8n publish:workflow --id=AGESTMockV1

n8n start &
n8n_pid=$!
node dist/api/deployment.js &
api_pid=$!
trap 'kill "$api_pid" "$n8n_pid" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT

while kill -0 "$n8n_pid" && kill -0 "$api_pid"; do
  sleep 1
done
exit 1
