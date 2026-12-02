# Rota Trace installer: installs the `rota` command from GitHub, then runs
# `rota setup`, which asks where traces go (trace server URL, then an enroll
# token or a public/secret key pair; Enter keeps traces on this machine) and
# connects every coding agent it finds.
#
#   irm https://raw.githubusercontent.com/dogaxeronauts/agent-trace/main/install.ps1 | iex
#
# Nothing secret is in this script or on its command line: the token and the
# secret key are typed at a hidden prompt and saved in ~\.rotaengine\rotaengine.env.
# Set $env:AGENT_TRACE_REF to pin a tag or commit (default: the main branch).
#
# Everything runs inside one script block: a partial download runs nothing, it
# never calls `exit` (that would close your window) and leaves no variables behind.
& {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'
  $RotaRepo = 'dogaxeronauts/agent-trace'

  try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node not found; install Node.js >= 22: https://nodejs.org' }
    $nodeVersion = (& node -p 'process.versions.node').Trim()
    if ([int]($nodeVersion.Split('.')[0]) -lt 22) { throw "node v$nodeVersion is too old; rota needs Node.js >= 22" }
    $npm = if ($env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }
    if (-not (Get-Command $npm -ErrorAction SilentlyContinue)) { throw 'npm not found (it ships with Node.js)' }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git not found; npm needs it to install from GitHub: https://git-scm.com/download/win' }

    $source = "github:$RotaRepo"
    if ($env:AGENT_TRACE_REF) { $source = "$source#$($env:AGENT_TRACE_REF)" }
    Write-Host "installing      $source (builds once, takes a minute)"
    & $npm install -g --no-fund --no-audit --loglevel=error $source | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "npm install -g $source failed (exit $LASTEXITCODE, see above)" }
    $rota = Get-Command rota -ErrorAction SilentlyContinue
    if (-not $rota) { throw 'installed, but rota is not on PATH; open a new terminal or add the npm global folder (npm prefix -g) to PATH' }
    Write-Host "rota installed  $($rota.Source)"
    Write-Host ''

    & $rota.Source setup
    if ($LASTEXITCODE -ne 0) { throw "rota setup finished with exit $LASTEXITCODE (see above); run it again any time with: rota setup" }
  } catch {
    Write-Host "error: $($_.Exception.Message)" -ForegroundColor Red
    $global:LASTEXITCODE = 1
  }
}
