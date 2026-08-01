<#
.SYNOPSIS
  nenrin dream nightly runner (Windows Scheduled Task).

.DESCRIPTION
  各 lane の cwd で `bun hooks/nenrin-dream.ts` 相当を実行し、
  stdout/stderr を capture、exit code を check、log を <cwd>/.nenrin/cron.log に
  append、失敗時は NENRIN_ALERT_SCRIPT (Discord post 等) 経由で 60 秒以内に
  push する。

  Issue: https://github.com/edhiblemeer/nenrin/issues/10
  Root cause: meer lane 22:00 dream ingest 76 分 誰にも届かず (2026-07-31).
  Fix: 失敗が「静か」に消えないよう、外部 alert path を強制する。

.PARAMETER Cwd
  Lane の cwd。既定はカレントディレクトリ。ここに .nenrin/ が展開される。

.PARAMETER NenrinRepo
  nenrin repo (hooks/nenrin-dream.ts の親)。既定は script 自身の位置から解決。

.PARAMETER AlertScript
  失敗時に呼び出す script (Python)。既定は env NENRIN_ALERT_SCRIPT、
  それも無ければ <Cwd>/scripts/discord_secretary_post.py。

.PARAMETER TimeoutSec
  bun 実行の timeout。既定 300 秒 (5 分)。超えると kill + 失敗扱い。

.PARAMETER AlertTimeoutSec
  alert 送信の timeout。既定 60 秒 (issue #10 の SLA)。

.PARAMETER DryRun
  実行せず、alert path だけ test する (擬似 FAIL を通知)。

.EXAMPLE
  pwsh -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 -Cwd D:\dev\meer-manager

.EXAMPLE
  pwsh -File D:\dev\nenrin\scripts\cron\dream-nightly.ps1 -Cwd D:\dev\meer-manager -DryRun

.NOTES
  ExitCode:
    0 = 成功 (log append のみ)
    1 = dream exit != 0
    2 = timeout
    3 = alert 送信失敗 (dream 自体は通ったが notify path 死亡)
    4 = 引数/環境エラー (bun 不在、cwd 不在 等)
#>
[CmdletBinding()]
param(
  [string]$Cwd            = (Get-Location).Path,
  [string]$NenrinRepo     = $null,
  [string]$AlertScript    = $null,
  [int]   $TimeoutSec     = 300,
  [int]   $AlertTimeoutSec = 60,
  [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
Set-StrictMode -Version Latest

# --- resolve paths -----------------------------------------------------------

if (-not $NenrinRepo) {
  # scripts/cron/dream-nightly.ps1 → repo root = 2 階層上
  $NenrinRepo = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path
}

$hookFile = Join-Path $NenrinRepo 'hooks/nenrin-dream.ts'
$logDir   = Join-Path $Cwd '.nenrin'
$logFile  = Join-Path $logDir 'cron.log'

if (-not (Test-Path $Cwd)) {
  Write-Error "cwd not found: $Cwd"
  exit 4
}
if (-not (Test-Path $hookFile)) {
  Write-Error "hook not found: $hookFile"
  exit 4
}
if (-not (Test-Path $logDir)) {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

if (-not $AlertScript) {
  $AlertScript = $env:NENRIN_ALERT_SCRIPT
}
if (-not $AlertScript) {
  $AlertScript = Join-Path $Cwd 'scripts/discord_secretary_post.py'
}

# --- helpers -----------------------------------------------------------------

function Get-IsoTimestamp {
  return (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
}

function Write-CronLog {
  param([string]$Line)
  $stamped = "[$(Get-IsoTimestamp)] $Line"
  # Out-File で utf-8 append。concurrent write は想定しない (1 lane = 1 task)。
  Add-Content -LiteralPath $logFile -Value $stamped -Encoding utf8
}

function Send-Alert {
  param(
    [string]$Message,
    [int]   $TimeoutSec
  )
  if (-not (Test-Path $AlertScript)) {
    Write-CronLog "ALERT_SCRIPT not found: $AlertScript (message dropped: $Message)"
    return $false
  }
  # python <script> "<text>"  (secretary/scripts/discord_secretary_post.py 互換)
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName  = 'python'
    $psi.Arguments = '"' + $AlertScript.Replace('"','\"') + '" "' + $Message.Replace('"','\"') + '"'
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError  = $true
    $psi.UseShellExecute        = $false
    $psi.CreateNoWindow         = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
      try { $proc.Kill() } catch {}
      Write-CronLog "ALERT_TIMEOUT after ${TimeoutSec}s: $AlertScript"
      return $false
    }
    if ($proc.ExitCode -ne 0) {
      $stderr = $proc.StandardError.ReadToEnd()
      Write-CronLog "ALERT_FAIL exit=$($proc.ExitCode) stderr=$stderr"
      return $false
    }
    Write-CronLog "ALERT_OK sent via $AlertScript"
    return $true
  } catch {
    Write-CronLog "ALERT_EXCEPTION $($_.Exception.Message)"
    return $false
  }
}

# --- main --------------------------------------------------------------------

Write-CronLog "START cwd=$Cwd repo=$NenrinRepo dryRun=$DryRun timeout=${TimeoutSec}s"

if ($DryRun) {
  $msg = "[nenrin dream DRY-RUN] $(Get-IsoTimestamp) cwd=$Cwd — alert path test only"
  $ok = Send-Alert -Message $msg -TimeoutSec $AlertTimeoutSec
  Write-CronLog "DRY_RUN_END ok=$ok"
  if ($ok) { exit 0 } else { exit 3 }
}

# bun hooks/nenrin-dream.ts を stdin JSON 付きで起動
$hookInput = ConvertTo-Json @{ cwd = $Cwd; trigger = 'cron.nightly' } -Compress

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName  = 'bun'
$psi.Arguments = '"' + $hookFile.Replace('"','\"') + '"'
$psi.WorkingDirectory       = $Cwd
$psi.RedirectStandardInput  = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError  = $true
$psi.UseShellExecute        = $false
$psi.CreateNoWindow         = $true

$proc = $null
try {
  $proc = [System.Diagnostics.Process]::Start($psi)
} catch {
  Write-CronLog "BUN_START_FAIL $($_.Exception.Message)"
  Send-Alert -Message "[nenrin dream FAIL] $(Get-IsoTimestamp) cwd=$Cwd — bun start failed: $($_.Exception.Message)" -TimeoutSec $AlertTimeoutSec | Out-Null
  exit 4
}

$proc.StandardInput.Write($hookInput)
$proc.StandardInput.Close()

$stdoutTask = $proc.StandardOutput.ReadToEndAsync()
$stderrTask = $proc.StandardError.ReadToEndAsync()

if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
  try { $proc.Kill() } catch {}
  $partialErr = ''
  try { $partialErr = $stderrTask.Result } catch {}
  Write-CronLog "TIMEOUT after ${TimeoutSec}s stderr=$partialErr"
  Send-Alert -Message "[nenrin dream TIMEOUT] $(Get-IsoTimestamp) cwd=$Cwd — exceeded ${TimeoutSec}s. tail: $partialErr" -TimeoutSec $AlertTimeoutSec | Out-Null
  exit 2
}

$stdout   = $stdoutTask.Result
$stderr   = $stderrTask.Result
$exitCode = $proc.ExitCode

Write-CronLog "END exit=$exitCode stdout_bytes=$($stdout.Length) stderr_bytes=$($stderr.Length)"
if ($stdout) { Write-CronLog "STDOUT $stdout" }
if ($stderr) { Write-CronLog "STDERR $stderr" }

# 失敗判定: exit code != 0 OR stderr に "error" (nenrin-dream は基本 silent なので
# stderr が出た時点で異常扱い)
$failed = ($exitCode -ne 0) -or ($stderr -and $stderr.Trim().Length -gt 0)

if ($failed) {
  $summary = "[nenrin dream FAIL] $(Get-IsoTimestamp) cwd=$Cwd exit=$exitCode`nstderr: $($stderr.Substring(0,[Math]::Min(500,$stderr.Length)))"
  $alertOk = Send-Alert -Message $summary -TimeoutSec $AlertTimeoutSec
  if (-not $alertOk) { exit 3 }
  exit 1
}

exit 0
