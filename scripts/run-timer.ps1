param([switch]$Repeat)

$ErrorActionPreference = 'Stop'
foreach ($name in 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility') {
    Import-Module -Name (Join-Path $PSHOME "Modules\$name\$name.psd1")
}

function Invoke-BatchWatchTick {
    $tokenPath = Join-Path $env:LOCALAPPDATA 'BatchWatch\timer-token'
    $secureToken = Get-Content -LiteralPath $tokenPath -Raw | ConvertTo-SecureString
    $token = [Net.NetworkCredential]::new('', $secureToken).Password
    if ($token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid BatchWatch timer token.' }

    $result = Invoke-RestMethod -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0 -Method Post `
        -Uri 'https://batchwatch-doyoon.dle7908.chatgpt.site/api/monitor/timer' `
        -Headers @{ Authorization = 'Bearer ' + $token }
    if ($null -eq $result.checks.timer.checked_at) { throw 'BatchWatch did not record this timer check.' }
}

if (!$Repeat) {
    Invoke-BatchWatchTick
    return
}

$lock = [Threading.Mutex]::new($false, 'Local\BatchWatchScheduledMonitor')
$acquired = $false
try {
    try { $acquired = $lock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (!$acquired) { return }

    while ($true) {
        $nextCheck = [DateTimeOffset]::UtcNow.AddMinutes(5)
        try { Invoke-BatchWatchTick }
        catch { Write-Warning ('BatchWatch timer could not record this check. ' + $_.Exception.Message) }

        do {
            $remaining = [Math]::Ceiling(($nextCheck - [DateTimeOffset]::UtcNow).TotalSeconds)
            if ($remaining -gt 0) { Start-Sleep -Seconds ([Math]::Min($remaining, 30)) }
        } while ($remaining -gt 0)
    }
} finally {
    if ($acquired) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
