#!/usr/bin/env bash
# guard.sh — Claude Code PreToolUse hook
# Hook 2 (destructive ops), Hook 3 (main branch protection),
# Hook 4 (push-before-lint/typecheck)
#
# Reads JSON from stdin: {"tool_name": "Bash", "tool_input": {"command": "..."}, "cwd": "..."}
# exit 0 = allow, exit 2 = block (stderr shown as error message)
#
# WHY guard.mjs: the checks need a shell tokenizer (quotes, `cd` order, git global options,
# per-push arguments). That is not maintainable with grep, and `grep -P` does not exist on
# stock macOS. This wrapper only passes stdin to guard.mjs and loads the optional plugins.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT=$(cat)

if ! command -v node >/dev/null 2>&1; then
  echo "❌ guard: node is not on PATH, so the command cannot be checked. Blocked." >&2
  exit 2
fi

# Any failure of the analyzer blocks the tool call (fail closed).
if ! printf '%s' "$INPUT" | node "$SCRIPT_DIR/guard.mjs"; then
  exit 2
fi

# ============================================================
# Plugin loader: guards.d/*.sh を自動読み込み
# .disabled 拡張子を外すだけで有効化できる
# Plugins can read $INPUT (hook JSON) and $COMMAND (Bash command, empty for other tools).
# ============================================================
shopt -s nullglob
PLUGINS=("$SCRIPT_DIR"/guards.d/*.sh)
if [[ ${#PLUGINS[@]} -gt 0 ]]; then
  COMMAND=$(printf '%s' "$INPUT" | node "$SCRIPT_DIR/guard.mjs" --print-command)
  export INPUT COMMAND
  for hook in "${PLUGINS[@]}"; do
    # shellcheck source=/dev/null
    [[ -f "$hook" ]] && source "$hook"
  done
fi

exit 0
