#!/usr/bin/env bash
# The scan step of this action. Messages of the command stay out of the result file: mixed into
# it, the file could not be read, the count was 0 and the threshold always passed.
# A result that cannot be read fails the step; it is never "0 findings".
set -uo pipefail

fl() { if command -v faultline > /dev/null 2>&1; then faultline "$@"; else node "$ACTION_PATH/../../../packages/cli/bin/faultline.js" "$@"; fi; }

case "$INPUT_OUTPUT_FORMAT" in
  sarif) EXT="sarif.json" ;; html) EXT="html" ;; markdown) EXT="md" ;; json) EXT="json" ;;
  *) echo "::error::output-format must be sarif, json, html or markdown"; exit 1 ;;
esac
REPORT_PATH="${RUNNER_TEMP}/faultline-report.${EXT}"
SCAN_JSON="${RUNNER_TEMP}/faultline-scan.json"

if [ -n "$INPUT_TEMPLATES" ]; then ARGS=(scan --templates "$INPUT_TEMPLATES")
elif [ -n "$INPUT_DIR" ]; then ARGS=(scan --dir "$INPUT_DIR")
elif [ -n "$INPUT_INPUT" ]; then ARGS=(scan --input "$INPUT_INPUT")
else echo "::error::One of 'input', 'dir', or 'templates' must be specified"; exit 1; fi
ARGS+=(--provider "$INPUT_PROVIDER" --output-format json)
if [ "$INPUT_MIN_CONFIDENCE" != "0.0" ]; then ARGS+=(--min-confidence "$INPUT_MIN_CONFIDENCE"); fi
if [ -n "$INPUT_RULES" ]; then ARGS+=(--rules "$INPUT_RULES"); fi

echo "::group::Faultline scan"
echo "Running: faultline ${ARGS[*]}"
fl "${ARGS[@]}" > "$SCAN_JSON"
echo "::endgroup::"

if ! COUNTS=$(node "$ACTION_PATH/count.mjs" "$SCAN_JSON"); then
  echo "::error::Faultline gave no result that can be read. Nothing was checked. What it said:"
  head -c 2000 "$SCAN_JSON"
  exit 1
fi
read -r FINDINGS CRITICAL HIGH ONE_TEXT <<< "$COUNTS"

# One text is scanned once and shown in the form that was asked for. A folder has only the JSON form.
if [ "$INPUT_OUTPUT_FORMAT" != "json" ] && [ "$ONE_TEXT" = "one" ]; then
  fl report --input "$SCAN_JSON" --output-format "$INPUT_OUTPUT_FORMAT" > "$REPORT_PATH" || exit 1
else
  REPORT_PATH="$SCAN_JSON"
fi

{
  echo "report_path=$REPORT_PATH"
  echo "scan_json=$SCAN_JSON"
  echo "one_text=$ONE_TEXT"
  echo "findings_count=$FINDINGS"
  echo "critical_count=$CRITICAL"
  echo "high_count=$HIGH"
} >> "$GITHUB_OUTPUT"
echo "::notice::Faultline scan complete: $FINDINGS findings ($CRITICAL critical, $HIGH high)"
