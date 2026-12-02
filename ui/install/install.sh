#!/bin/sh
# rota installer: installs the `rota` command and remembers this RotaEngine server.
#
#   curl -fsSL __ROTA_URL__/install.sh | sh
#
# Then, in your agent's folder:
#
#   rota trace connect --stream      # or --stop
#
# The script only installs the CLI and writes AGENT_TRACE_URL to
# ~/.rotaengine/rotaengine.env (created owner-only if missing, never overwritten).
# Keys come from the environment or that file; nothing secret is in this script.
#
# The whole script is a function called on the last line, so a partial download
# runs nothing.

ROTA_URL='__ROTA_URL__'
# Versioned so npm never reuses an older cached CLI.
ROTA_CLI='__ROTA_CLI__'

main() {
  set -eu
  case "${1:-}" in
    "") ;;
    -h | --help) printf 'usage: curl -fsSL %s/install.sh | sh\n' "$ROTA_URL"; return 0 ;;
    *) die "unknown argument: $1 (the installer takes none)" ;;
  esac

  command -v node >/dev/null 2>&1 || die "node not found; install Node.js >= 20: https://nodejs.org"
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
    || die "node $(node -v) is too old; rota needs Node.js >= 20"
  command -v npm >/dev/null 2>&1 || die "npm not found (it ships with Node.js)"

  npm install -g --silent --no-fund --no-audit "$ROTA_CLI" >/dev/null || die "npm install -g failed (see above)"
  command -v rota >/dev/null 2>&1 || die "installed, but rota is not on PATH; add \$(npm prefix -g)/bin to PATH"

  dir="${HOME:?HOME is not set}/.rotaengine"
  file="$dir/rotaengine.env"
  if [ ! -f "$file" ]; then
    (umask 077 && mkdir -p "$dir" && printf 'AGENT_TRACE_URL=%s\n' "$ROTA_URL" >"$file")
  elif ! grep -q '^[[:space:]]*AGENT_TRACE_URL=' "$file"; then
    printf '\nAGENT_TRACE_URL=%s\n' "$ROTA_URL" >>"$file"
  fi

  printf 'rota installed  %s\n' "$(command -v rota)"
  printf 'server          %s\n' "$ROTA_URL"
  printf '\nnext, in your agent folder:\n\n  rota trace connect --stream    # or --stop\n\n'
}

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

main "$@"
