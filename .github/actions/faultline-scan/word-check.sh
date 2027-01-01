#!/usr/bin/env bash
# The EU AI Act word check of this action. It tells a stop rule from a check that could not run.
set -uo pipefail

fl() { if command -v faultline > /dev/null 2>&1; then faultline "$@"; else node "$ACTION_PATH/../../../packages/cli/bin/faultline.js" "$@"; fi; }
no_result() { echo "compliance-status=fail" >> "$GITHUB_OUTPUT"; echo "::error::EU AI Act word check: $1"; exit 1; }

if [ "$ONE_TEXT" != "one" ] || [ ! -f "$SCAN_JSON" ]; then
  no_result "it could not run. It reads the scan of one text: use 'input', not 'dir' or 'templates'."
fi
ARGS=(compliance-report --input "$SCAN_JSON")
if [ -n "$INPUT_PROJECT_NAME" ]; then ARGS+=(--project-name "$INPUT_PROJECT_NAME"); fi
if [ -n "$INPUT_THRESHOLD" ]; then ARGS+=(--threshold "$INPUT_THRESHOLD"); fi
if [ "$INPUT_STRICT" = "true" ]; then ARGS+=(--strict); fi

EXIT_CODE=0
OUTPUT=$(fl "${ARGS[@]}" --ci --output "${RUNNER_TEMP}/eu-compliance-report.json") || EXIT_CODE=$?
echo "::group::EU AI Act word check"
echo "$OUTPUT"
echo "::endgroup::"
if [ "$INPUT_COMPLIANCE_SARIF" = "true" ]; then fl "${ARGS[@]}" --format sarif --output "${RUNNER_TEMP}/compliance.sarif" || true; fi

if [ "$EXIT_CODE" -eq 0 ]; then
  echo "compliance-status=pass" >> "$GITHUB_OUTPUT"
  echo "::notice::EU AI Act word check: no stop rule is met. That does not say that a system meets the Act."
elif grep -q '^Stop rules met:' <<< "$OUTPUT"; then
  echo "compliance-status=fail" >> "$GITHUB_OUTPUT"
  echo "::error::EU AI Act word check: a stop rule is met. $(sed -n 's/^  - //p' <<< "$OUTPUT" | tr '\n' ' ')"
  exit 1
else
  no_result "it could not run. The log above says why."
fi
