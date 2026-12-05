$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 downloads very slowly while it draws a progress bar, and Windows Server 2016 still defaults to old TLS.
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$Version = "0.16.0"
$ArchiveSha256 = "105ee8943c3ef21684fe69c5784119c2232c1c072e780171a11ee9f12540f7bd"
$BaseUrl = if ($env:WORKFORCIO_URL) { $env:WORKFORCIO_URL } else { "https://workforce-command-production.vercel.app" }
$Code = if ($env:WORKFORCIO_CODE) { $env:WORKFORCIO_CODE } else { Read-Host "Workforcio one-time code" }
$Adapter = if ($env:WORKFORCIO_ADAPTER) { $env:WORKFORCIO_ADAPTER } else { "hermes" }
$AdapterConfig = $env:WORKFORCIO_ADAPTER_CONFIG

Write-Host "[1/5] Checking this machine"
function Get-NodeMajor($Path) { try { [int](& $Path -p "process.versions.node.split('.')[0]") } catch { 0 } }
$NodeCommand = Get-Command node -ErrorAction SilentlyContinue
$NodeExe = if ($NodeCommand) { $NodeCommand.Source } else { $null }
if (-not $NodeExe -or (Get-NodeMajor $NodeExe) -lt 20) {
  # Windows Server images on AWS, Azure and Google Cloud don't include winget, so the gateway gets its own official
  # Node.js LTS build. It needs no administrator rights and changes nothing system-wide.
  $NodeVersion = "24.22.2"
  $NodePlatform, $NodeSha256 = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "win-arm64", "f47968c213105077f64c6510f007632c0ca2574802a0b5067c327c49abe1c468" } else { "win-x64", "ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2" }
  $RuntimeDir = Join-Path $env:LOCALAPPDATA "Workforcio\Node"
  $NodeExe = Join-Path $RuntimeDir "node-v$NodeVersion-$NodePlatform\node.exe"
  if (-not (Test-Path $NodeExe)) {
    Write-Host "Node.js 20+ was not found. Installing a private Node.js $NodeVersion for the gateway."
    $NodeArchive = Join-Path $env:TEMP "node-v$NodeVersion-$NodePlatform.zip"
    try { Invoke-WebRequest "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-$NodePlatform.zip" -OutFile $NodeArchive -UseBasicParsing }
    catch { throw "This machine couldn't download Node.js from nodejs.org. Check that it can make outbound HTTPS connections, then run this command again." }
    if ((Get-FileHash $NodeArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $NodeSha256) { throw "Node.js package verification failed." }
    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    Expand-Archive $NodeArchive -DestinationPath $RuntimeDir -Force
    Remove-Item $NodeArchive -Force -ErrorAction SilentlyContinue
  }
}
if ((Get-NodeMajor $NodeExe) -lt 20) { throw "Workforcio needs Node.js 20+. Install the current LTS release from https://nodejs.org, then run this command again." }

$Root = Join-Path $env:LOCALAPPDATA "Workforcio\Gateway"
$ConfigDir = Join-Path $env:APPDATA "Workforcio\Gateway"
$TokenFile = Join-Path $ConfigDir "token"
$ConfigFile = Join-Path $ConfigDir "config.json"
$Archive = Join-Path $env:TEMP "workforcio-gateway-$Version.zip"
New-Item -ItemType Directory -Force -Path $Root,$ConfigDir | Out-Null
Write-Host "[2/5] Downloading the verified Workforcio Gateway"
# Workforcio is served over IPv4 only, so IPv6-only servers can't reach it.
try { Invoke-WebRequest "$BaseUrl/gateway/releases/$Version/workforcio-gateway-$Version.zip" -OutFile $Archive -UseBasicParsing }
catch { throw "This machine couldn't reach $BaseUrl. Check that its firewall or security group allows outbound HTTPS (TCP 443) and that it has a public IPv4 address or a NAT gateway." }
if ((Get-FileHash $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $ArchiveSha256) { throw "Gateway package verification failed." }
Remove-Item (Join-Path $Root "*") -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $Archive -DestinationPath $Root -Force

if ($Adapter -eq "hermes") {
  Write-Host "[3/5] Finding your Hermes agents"
  $Hermes = Get-Command hermes -ErrorAction SilentlyContinue
  if (-not $Hermes) { throw "Hermes is not installed or is not available in PATH. Install Hermes, then run the same Workforcio command again." }
  $AdapterObject = @{ type = "hermes"; executable = $Hermes.Source }
} elseif ($Adapter -eq "openclaw") {
  Write-Host "[3/5] Finding your OpenClaw agents"
  $OpenClaw = Get-Command openclaw -ErrorAction SilentlyContinue
  if (-not $OpenClaw) { throw "OpenClaw was not found. Install and configure OpenClaw first, then run this command again." }
  $AdapterObject = @{ type = "openclaw"; executable = $OpenClaw.Source }
} elseif ($Adapter -eq "generic-cli") {
  if (-not $AdapterConfig) { throw "Custom CLI adapter configuration is required." }
  $PaddedLength = [int]([Math]::Ceiling($AdapterConfig.Length / 4.0) * 4)
  $AdapterObject = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($AdapterConfig.Replace('-','+').Replace('_','/').PadRight($PaddedLength,'='))) | ConvertFrom-Json
} else { throw "Unsupported adapter: $Adapter" }

@{ baseUrl=$BaseUrl; tokenFile=$TokenFile; adapter=$AdapterObject; heartbeatMs=30000; pollMs=2000 } | ConvertTo-Json -Depth 8 | Set-Content -Encoding UTF8 $ConfigFile
Write-Host "[4/5] Connecting this machine to your Workforcio account"
& $NodeExe (Join-Path $Root "src\cli.mjs") enroll --url $BaseUrl --code $Code --token-file $TokenFile
$Acl = Get-Acl $TokenFile
$Acl.SetAccessRuleProtection($true,$false)
$Rule = New-Object System.Security.AccessControl.FileSystemAccessRule($env:USERNAME,"FullControl","Allow")
$Acl.SetAccessRule($Rule)
Set-Acl $TokenFile $Acl

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$Root\src\cli.mjs`" run --config `"$ConfigFile`""
# Task Scheduler's defaults stop a task after 72 hours and on battery power; the gateway must keep running.
$Settings = New-ScheduledTaskSettingsSet -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$IsAdmin = ([Security.Principal.WindowsPrincipal]$Identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($IsAdmin) {
  # Nobody signs in to a cloud server after it reboots, so also start at boot. S4U runs as this account without storing its password.
  $Principal = New-ScheduledTaskPrincipal -UserId $Identity.Name -LogonType S4U -RunLevel Limited
  $Triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn))
  Register-ScheduledTask -TaskName "Workforcio Gateway" -Action $Action -Trigger $Triggers -Settings $Settings -Principal $Principal -Force | Out-Null
} else {
  Register-ScheduledTask -TaskName "Workforcio Gateway" -Action $Action -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Settings $Settings -Force | Out-Null
}
Start-ScheduledTask -TaskName "Workforcio Gateway"
$Task = Get-ScheduledTask -TaskName "Workforcio Gateway" -ErrorAction SilentlyContinue
if (-not $Task) { throw "The gateway started, but Windows did not retain its automatic startup task." }
$TriggerClasses = @($Task.Triggers | ForEach-Object { $_.CimClass.CimClassName })
if ($IsAdmin) {
  if ($TriggerClasses -notcontains "MSFT_TaskBootTrigger") { throw "The Workforcio startup task is missing its boot trigger." }
  Write-Host "Persistence: Verified: Windows starts the gateway at boot, before anyone signs in."
} else {
  if ($TriggerClasses -notcontains "MSFT_TaskLogonTrigger") { throw "The Workforcio startup task is missing its logon trigger." }
  Write-Host "Persistence: Verified: Windows starts the gateway automatically when $env:USERNAME signs in."
  Write-Host "On a server nobody signs in to, run PowerShell as Administrator and run this command again so the gateway also starts at boot."
}
Write-Host "[5/5] Workforcio Gateway $Version started. Return to Workforcio; it will confirm when the first heartbeat arrives."
