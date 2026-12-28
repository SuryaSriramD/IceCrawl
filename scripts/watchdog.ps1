# Restarts IceCrawl when it stops answering on this PC. Docker's own health check runs inside the container,
# so it cannot see a dead port on the Windows side.
#   scripts\watchdog.ps1            check once
#   scripts\watchdog.ps1 -Install   check every 5 minutes (adds the scheduled task IceCrawlWatchdog for this user)
#   scripts\watchdog.ps1 -DryRun    only say what would be restarted
param(
  [switch]$Install,
  [switch]$DryRun,
  [string]$ApiUrl = 'http://127.0.0.1:3002/health',
  [string]$McpUrl = 'http://127.0.0.1:3003/health',
  # the worker too: it clears stuck batches when it starts
  [string[]]$Containers = @('icecrawl-api-1', 'icecrawl-worker-1'),
  [string]$McpTask = 'IceCrawlMCP',
  [int]$Tries = 3,
  [int]$WaitSeconds = 20
)
$log = Join-Path $env:USERPROFILE '.config\icecrawl\watchdog.log'

if ($Install) {
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName 'IceCrawlWatchdog' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Write-Output "IceCrawlWatchdog runs every 5 minutes; restarts are logged in $log"
  return
}

function Write-Log([string]$text) {
  $line = "$(Get-Date -Format s) $text"
  Write-Output $line
  if ($DryRun) { return }
  New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
  Add-Content -Path $log -Value $line -Encoding utf8
}

# Several tries, so a PC that has just woken up gets time to recover.
function Test-Answers([string]$url) {
  for ($i = 1; $i -le $Tries; $i++) {
    try {
      if ((Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 10).StatusCode -eq 200) { return $true }
    } catch { }
    if ($i -lt $Tries) { Start-Sleep -Seconds $WaitSeconds }
  }
  return $false
}

if (-not (Test-Answers $ApiUrl)) {
  # Only a running container: one that was stopped by hand stays stopped, and Docker Desktop itself is never touched.
  foreach ($container in $Containers) {
    $state = & docker inspect -f '{{.State.Status}}' $container
    if ($state -ne 'running') {
      Write-Log "API does not answer; container $container is '$state', left alone"
    } elseif ($DryRun) {
      Write-Log "API does not answer; would restart $container"
    } else {
      & docker restart $container | Out-Null
      Write-Log "API did not answer; restarted $container (exit $LASTEXITCODE)"
    }
  }
}

if (-not (Test-Answers $McpUrl)) {
  if (-not (Get-ScheduledTask -TaskName $McpTask -ErrorAction SilentlyContinue)) {
    Write-Log "MCP server does not answer; there is no task $McpTask to restart"
  } elseif ($DryRun) {
    Write-Log "MCP server does not answer; would restart task $McpTask"
  } else {
    # the task only starts the server, so a hung one has to be stopped by its port
    Get-NetTCPConnection -LocalPort ([uri]$McpUrl).Port -State Listen -ErrorAction SilentlyContinue |
      ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } |
      Where-Object { $_.ProcessName -eq 'node' } | Stop-Process -Force
    Stop-ScheduledTask -TaskName $McpTask
    Start-ScheduledTask -TaskName $McpTask
    Write-Log "MCP server did not answer; restarted task $McpTask"
  }
}
