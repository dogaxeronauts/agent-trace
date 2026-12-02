#!/bin/sh
# Rota Trace installer: installs the `rota` command from GitHub, then runs
# `rota setup`, which asks where traces go (trace server URL, then an enroll
# token or a public/secret key pair; Enter keeps traces on this machine) and
# connects every coding agent it finds.
#
#   curl -fsSL https://raw.githubusercontent.com/dogaxeronauts/agent-trace/main/install.sh | sh
#
# Arguments go to `rota setup`:
#
#   curl -fsSL …/install.sh | sh -s -- --only claude,cursor
#
# Nothing secret is in this script or on its command line: the token and the
# secret key are typed at a hidden prompt and saved owner-only in
# ~/.rotaengine/rotaengine.env.
#
# The whole script is a function called on the last line, so a partial download
# runs nothing.

ROTA_REPO='dogaxeronauts/agent-trace'

main() {
  set -eu
  case "${1:-}" in
    -h | --help)
      printf 'usage: curl -fsSL https://raw.githubusercontent.com/%s/main/install.sh | sh [-s -- <rota setup options>]\n' "$ROTA_REPO"
      return 0
      ;;
  esac

  command -v node >/dev/null 2>&1 || die "node not found; install Node.js >= 22: https://nodejs.org"
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
    || die "node $(node -v) is too old; rota needs Node.js >= 22"
  command -v npm >/dev/null 2>&1 || die "npm not found (it ships with Node.js)"
  command -v git >/dev/null 2>&1 || die "git not found; npm needs it to install from GitHub"

  # AGENT_TRACE_REF pins a tag or commit (default: the main branch).
  source="github:$ROTA_REPO${AGENT_TRACE_REF:+#$AGENT_TRACE_REF}"
  printf 'installing      %s (builds once, takes a minute)\n' "$source"
  npm install -g --no-fund --no-audit --loglevel=error "$source" >/dev/null || die "npm install -g $source failed (see above)"
  command -v rota >/dev/null 2>&1 || die "installed, but rota is not on PATH; add \$(npm prefix -g)/bin to PATH"
  printf 'rota installed  %s\n\n' "$(command -v rota)"

  # `curl | sh` gives the script's stdin to the pipe, so the questions read the terminal.
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    rota setup "$@" </dev/tty
  else
    rota setup "$@"
    printf '\nno terminal to ask on: run `rota setup` yourself to send traces to a RotaEngine server\n'
  fi
}

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

main "$@"
