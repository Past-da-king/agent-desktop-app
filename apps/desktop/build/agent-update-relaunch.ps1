param([switch]$Register)

$ErrorActionPreference = 'Stop'
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$taskName = "Agent Update Relaunch $userSid"
$agentExe = Join-Path $PSScriptRoot 'Agent.exe'

if ($Register) {
    $powerShell = Join-Path $PSHOME 'powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powerShell -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $PSCommandPath)
    $start = (Get-Date).AddMinutes(1)
    $trigger = New-ScheduledTaskTrigger -Once -At $start
    $trigger.EndBoundary = $start.AddMinutes(5).ToString('s')
    $principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -DeleteExpiredTaskAfter (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    exit
}

try {
    $sessionId = (Get-Process -Id $PID).SessionId
    $running = Get-Process -Name Agent -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq $sessionId -and $_.Path -eq $agentExe }
    if (-not $running -and (Test-Path -LiteralPath $agentExe -PathType Leaf)) {
        Start-Process -FilePath $agentExe -WorkingDirectory $PSScriptRoot
    }
} finally {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
