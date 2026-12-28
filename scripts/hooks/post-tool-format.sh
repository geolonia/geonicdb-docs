#!/usr/bin/env bash
# post-tool-format.sh — Claude Code PostToolUse hook
# Formats and lints a file after Write/Edit operations.
# WHY: Provides ms-level feedback (Layer 1). Biome is Rust-based and starts in
#      milliseconds, unlike ESLint which takes seconds.
#
# Usage: Called automatically by Claude Code via .claude/settings.json
# Input: hook JSON on stdin; the edited file is tool_input.file_path.
#        A path given as the first argument is used instead (manual runs).
# Exit:  0 = nothing to report, 2 = format or lint failed (diagnostics on stderr,
#        which Claude Code passes back to Claude).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"

FILE_PATH="${1:-}"
if [[ -z "$FILE_PATH" && ! -t 0 ]]; then
  command -v node >/dev/null 2>&1 || exit 0
  FILE_PATH=$(node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      try {
        const path = JSON.parse(raw)?.tool_input?.file_path;
        if (typeof path === "string") process.stdout.write(path);
      } catch {}
    });
  ' 2>/dev/null) || exit 0
fi

if [[ -z "$FILE_PATH" ]]; then
  exit 0
fi

# Only process TypeScript/JavaScript files
if [[ ! "$FILE_PATH" =~ \.(ts|tsx|js|jsx|mjs|cjs)$ ]]; then
  exit 0
fi

# Only process files that exist
if [[ ! -f "$FILE_PATH" ]]; then
  exit 0
fi

# Use the project's own Biome. Without it (dependencies not installed) there is nothing to run;
# npx is avoided because it would download a different version.
BIOME="$PROJECT_DIR/node_modules/.bin/biome"
if [[ ! -x "$BIOME" ]]; then
  exit 0
fi

# Run from the project root so that biome.json and its ignore rules apply.
cd "$PROJECT_DIR" || exit 0

FAILED=0
DIAGNOSTICS=""

# --no-errors-on-unmatched: a file that biome.json ignores is not an error.

# Step 1: Auto-format with Biome
if ! OUTPUT=$("$BIOME" format --write --no-errors-on-unmatched "$FILE_PATH" 2>&1); then
  FAILED=1
  DIAGNOSTICS+="[biome format] Failed to format $FILE_PATH"$'\n'"$OUTPUT"$'\n'
fi

# Step 2: Lint check with Biome
if ! OUTPUT=$("$BIOME" check --no-errors-on-unmatched "$FILE_PATH" 2>&1); then
  FAILED=1
  DIAGNOSTICS+="[biome check] Lint errors in $FILE_PATH"$'\n'"$OUTPUT"$'\n'
fi

if [[ $FAILED -eq 1 ]]; then
  printf '%s' "$DIAGNOSTICS" >&2
  exit 2
fi

exit 0
