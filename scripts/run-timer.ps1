$ErrorActionPreference = 'Stop'
$tokenPath = Join-Path $env:LOCALAPPDATA 'BatchWatch\timer-token'
$secureToken = Get-Content -LiteralPath $tokenPath -Raw | ConvertTo-SecureString
$token = [Net.NetworkCredential]::new('', $secureToken).Password
if ($token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid BatchWatch timer token.' }

$result = Invoke-RestMethod -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0 -Method Post `
    -Uri 'https://batchwatch-doyoon.dle7908.chatgpt.site/api/monitor/timer' `
    -Headers @{ Authorization = 'Bearer ' + $token }
if ($null -eq $result.checks.timer.checked_at) { throw 'BatchWatch did not record this timer check.' }
