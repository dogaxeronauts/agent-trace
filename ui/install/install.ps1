# rota installer: installs the `rota` command and remembers this RotaEngine server.
#
#   irm __ROTA_URL__/install.ps1 | iex
#
# Then, in your agent's folder:
#
#   rota trace connect --stream      # or --stop
#
# The script only installs the CLI and writes AGENT_TRACE_URL to
# ~\.rotaengine\rotaengine.env (created if missing, never overwritten).
# Keys come from the environment or that file; nothing secret is in this script.
#
# Everything runs inside one script block: a partial download runs nothing, it
# never calls `exit` (that would close your window) and leaves no variables behind.
& {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'
  $RotaUrl = '__ROTA_URL__'
  # Versioned so npm never reuses an older cached CLI.
  $RotaCli = '__ROTA_CLI__'

  try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node not found; install Node.js >= 20: https://nodejs.org' }
    $nodeVersion = (& node -p 'process.versions.node').Trim()
    if ([int]($nodeVersion.Split('.')[0]) -lt 20) { throw "node v$nodeVersion is too old; rota needs Node.js >= 20" }
    $npm = if ($env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }
    if (-not (Get-Command $npm -ErrorAction SilentlyContinue)) { throw 'npm not found (it ships with Node.js)' }

    & $npm install -g --silent --no-fund --no-audit $RotaCli | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "npm install -g failed (exit $LASTEXITCODE, see above)" }
    $rota = Get-Command rota -ErrorAction SilentlyContinue
    if (-not $rota) { throw 'installed, but rota is not on PATH; open a new terminal or add the npm global folder (npm prefix -g) to PATH' }

    $dir = Join-Path $HOME '.rotaengine'
    $file = Join-Path $dir 'rotaengine.env'
    $line = "AGENT_TRACE_URL=$RotaUrl"
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
      [System.IO.File]::WriteAllText($file, "$line`n")
    } elseif (-not (Select-String -LiteralPath $file -Pattern '^\s*AGENT_TRACE_URL=' -Quiet)) {
      [System.IO.File]::AppendAllText($file, "`n$line`n")
    }

    Write-Host "rota installed  $($rota.Source)"
    Write-Host "server          $RotaUrl"
    Write-Host ''
    Write-Host 'next, in your agent folder:'
    Write-Host ''
    Write-Host '  rota trace connect --stream    # or --stop'
    Write-Host ''
  } catch {
    Write-Host "error: $($_.Exception.Message)" -ForegroundColor Red
    $global:LASTEXITCODE = 1
  }
}
