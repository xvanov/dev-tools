#Requires -Version 5.1
<#
.SYNOPSIS
    The local coding agent: one model server on this machine, and OpenCode talking only to it.
.DESCRIPTION
    local-agent start       free the GPU, load the model, wait until it answers
    local-agent stop        unload the model, start again whatever `start` stopped
    local-agent status      is it up, on which settings, and what it costs (-Json for programs)
    local-agent code [--think none|low|high] [dir]
                            OpenCode in a folder, local model only (more arguments go to OpenCode)
    local-agent bench       measure speed and memory (about a minute)
    local-agent logs        the end of the server's log
    local-agent share on    let your other machines use the model over Tailscale (share off ends it)
    local-agent install     folders, API key, OpenCode config, the on-demand task (no logon start),
                            and the 'local-agent' command in ~\.local\bin;
                            -Jarvis also puts OpenCode and the local model where termhub finds them
    local-agent uninstall   remove the task and the config it wrote; -Purge also removes engine and model

    Settings are config.json beside this script; a config.json in the data folder
    (%LOCALAPPDATA%\local-agent) overrides its top-level keys for this machine.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Position = 0)][ValidateSet('start', 'stop', 'status', 'code', 'bench', 'logs', 'share', 'install', 'uninstall', 'serve', 'help')][string]$Verb = 'help',
    [switch]$Json,
    [switch]$KeepOthers,
    [switch]$Purge,
    [switch]$Jarvis,
    [Parameter(Position = 1, ValueFromRemainingArguments = $true)][string[]]$Rest = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Data = if ($env:LOCAL_AGENT_DATA) { $env:LOCAL_AGENT_DATA } else { Join-Path $env:LOCALAPPDATA 'local-agent' }
$TaskName = 'local-agent'
$KeyFile = Join-Path $Data 'api-key'
$LogFile = Join-Path $Data 'logs\server.log'
$StoppedFile = Join-Path $Data 'stopped.json'
$OpencodeConfig = Join-Path $Data 'opencode.json'

function Get-Config {
    $c = [ordered]@{}
    foreach ($f in @((Join-Path $PSScriptRoot 'config.json'), (Join-Path $Data 'config.json'))) {
        if (Test-Path $f) { (Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $c[$_.Name] = $_.Value } }
    }
    return $c
}
$Cfg = Get-Config
$Strata = Join-Path $Data $Cfg.strata
$Model = Join-Path $Data $Cfg.model
$Url = "http://127.0.0.1:$($Cfg.port)"

# Strata keeps its program here. Its engine, launch files and logs go to %LOCALAPPDATA%\Strata whatever this says.
function Set-StrataEnv {
    $env:STRATA_DATA_DIR = Join-Path $Data 'strata'
    $env:LOCAL_AGENT_KEY = [IO.File]::ReadAllText($KeyFile).Trim()
    $env:STRATA_OFFLINE = '1'
    $env:HF_HUB_OFFLINE = '1'
    $env:DO_NOT_TRACK = '1'
}

function Resolve-LaunchArgs {
    # Access and key are fixed here, not in config.json: no setting can put the server on the network or drop the key.
    return @('launch', '--model-path', $Model) + @($Cfg.args | ForEach-Object { "$_" }) +
        @('--access', 'local', '--port', "$($Cfg.port)", '--api-key-env', 'LOCAL_AGENT_KEY', '--no-tui', '--yes')
}

# The processes of our server: the one listening on our port when its program is ours, and the engine it started.
function Get-Server {
    $c = Get-NetTCPConnection -State Listen -LocalPort $Cfg.port -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c) { return @() }
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = $($c.OwningProcess)"
    if (-not $p -or "$($p.ExecutablePath)" -notlike (Join-Path $Data 'strata\*')) { return @() }
    return @($p) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($p.ProcessId)" | Where-Object { $_.Name -like 'strata*' })
}

function Test-Health {
    try {
        $r = [Net.HttpWebRequest]::Create("$Url/health"); $r.Timeout = 2000; $r.Proxy = $null
        $a = $r.GetResponse(); $ok = [int]$a.StatusCode -eq 200; $a.Close(); return $ok
    } catch { return $false }
}

# Windows' energy saver holds the GPU and CPU to about a third of their speed, on mains power too. 1 = on, 2 = off.
function Test-EnergySaver {
    $v = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power' -Name EnergySaverState -ErrorAction SilentlyContinue
    return [bool]($v -and $v.EnergySaverState -eq 1)
}
function Show-EnergySaver { if (Test-EnergySaver) { Write-Warning "Windows' energy saver is on: the model runs at about a third of its speed. Settings > System > Power & battery > Energy saver." } }

function Get-Gpu {
    try {
        $v = (& nvidia-smi --query-gpu=memory.used,memory.free,temperature.gpu,power.draw --format=csv,noheader,nounits 2>$null | Select-Object -First 1) -split ',\s*'
        return [ordered]@{ usedMiB = [int]$v[0]; freeMiB = [int]$v[1]; tempC = [int]$v[2]; watts = [double]$v[3] }
    } catch { return $null }
}

# ---- the other things on this GPU --------------------------------------------------------
# Each is stopped only when running, and only what was stopped is started again.

function Get-Others {
    $p = @(Get-CimInstance Win32_Process)
    $out = @()
    foreach ($t in @($Cfg.pauseTasks)) {
        $task = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
        if ($task -and "$($task.State)" -eq 'Running') { $out += "task:$t" }
    }
    if ($p | Where-Object { $_.CommandLine -like '*voice-dictation\transcribe_server.py*' }) { $out += 'dictation' }
    if ($p | Where-Object { $_.Name -eq 'ollama.exe' -and $_.CommandLine -like '*serve*' }) { $out += 'ollama' }
    return $out
}

function Stop-Other([string]$What) {
    $match = switch -Wildcard ($What) {
        'task:pa-voice' { '*voice\server.py --models*' }
        'task:pa-capture-*' { "*audio\capture.py --stream $($What -replace '^task:pa-capture-','')*" }
        'dictation' { '*voice-dictation\*' }
        default { $null }
    }
    if ($What -like 'task:*') { Stop-ScheduledTask -TaskName ($What -replace '^task:', '') }
    $all = @(Get-CimInstance Win32_Process)
    $kill = @()
    if ($What -eq 'dictation') {
        # The loop first, or it starts the server again.
        $kill += $all | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*voice-dictation\server-loop.bat*' }
        $kill += $all | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -like '*voice-dictation\transcribe_server.py*' }
    } elseif ($What -eq 'ollama') {
        $kill += $all | Where-Object { $_.Name -eq 'ollama app.exe' }
        $kill += $all | Where-Object { $_.Name -eq 'ollama.exe' -and $_.CommandLine -like '*serve*' }
        $kill += $all | Where-Object { $_.Name -eq 'llama-server.exe' -and $_.ExecutablePath -like '*\Programs\Ollama\*' }
    } elseif ($match) { $kill += $all | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -like $match } }
    foreach ($x in $kill) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Start-Other([string]$What) {
    if ($What -like 'task:*') { Start-ScheduledTask -TaskName ($What -replace '^task:', ''); return }
    $file = if ($What -eq 'dictation') { Join-Path $env:LOCALAPPDATA 'voice-dictation\start-server-silent.vbs' } else { Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama app.exe' }
    if (-not (Test-Path $file)) { Write-Warning "cannot start ${What}: $file is missing"; return }
    # Through Explorer's own launcher, so it does not die with this shell's job (a termhub session has one).
    if ($What -eq 'dictation') { Start-Process wscript.exe -ArgumentList "`"$file`"" } else { Start-Process $file -ArgumentList 'hidden' }
}

# Windows PowerShell's ConvertFrom-Json emits a JSON array as one object, so it goes through a variable to be unrolled.
function Read-Stopped { if (Test-Path $StoppedFile) { $a = Get-Content $StoppedFile -Raw -Encoding UTF8 | ConvertFrom-Json; return @($a | ForEach-Object { "$_" }) } else { return @() } }

# ---- verbs -------------------------------------------------------------------------------

function Invoke-Start {
    Show-EnergySaver
    if (Test-Health) { Write-Host "Already running at $Url"; return }
    foreach ($f in @($Strata, $Model, $KeyFile)) { if (-not (Test-Path $f)) { throw "missing $f - run: local-agent install" } }
    if (-not $KeepOthers) {
        $others = @(Get-Others)
        if ($others.Count) {
            Write-Host "Stopping, until 'local-agent stop': $($others -join ', ')"
            # Written before anything stops, so a failed start still knows what to bring back.
            ConvertTo-Json -InputObject @(@(Read-Stopped) + $others | Select-Object -Unique) | Set-Content $StoppedFile -Encoding UTF8
            foreach ($o in $others) { Stop-Other $o }
            Start-Sleep -Seconds 2
        }
    }
    $g = Get-Gpu
    if ($g -and $g.freeMiB -lt $Cfg.minFreeVramMiB) { Write-Warning "only $($g.freeMiB) MiB of graphics memory is free; the model wants $($Cfg.minFreeVramMiB). Close GPU-heavy windows if it fails to load." }
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Loading $($Cfg.alias)..." -NoNewline
    $end = (Get-Date).AddSeconds($Cfg.loadTimeoutSeconds)
    Start-Sleep -Seconds 2
    while (-not (Test-Health)) {
        if ("$((Get-ScheduledTask -TaskName $TaskName).State)" -ne 'Running') { Write-Host ''; throw "the server stopped while loading; see: local-agent logs" }
        if ((Get-Date) -gt $end) { Write-Host ''; throw "not ready after $($Cfg.loadTimeoutSeconds) s; see: local-agent logs" }
        Write-Host '.' -NoNewline; Start-Sleep -Seconds 1
    }
    $g = Get-Gpu
    Write-Host " ready at $Url$(if ($g) { " ($($g.usedMiB) MiB of graphics memory in use)" })"
}

function Invoke-Stop {
    if (@(Get-Server).Count) {
        Set-StrataEnv
        & $Strata launch --stop
    } else { Write-Host 'The model was not running.' }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    # Conversations pushed out of the RAM cache are written here, and this engine has no switch for it Strata will pass on.
    $spill = Join-Path $Data 'conversation-spill'
    if (-not (Test-Health) -and (Test-Path $spill)) { Remove-Item $spill -Recurse -Force -ErrorAction SilentlyContinue }
    $back = @(Read-Stopped)
    if ($back.Count) {
        Start-Sleep -Seconds 1
        foreach ($o in $back) { Start-Other $o }
        Remove-Item $StoppedFile
        Write-Host "Started again: $($back -join ', ')"
    }
}

function Get-Status {
    $s = @(Get-Server)
    $up = [bool](Test-Health)
    $os = Get-CimInstance Win32_OperatingSystem
    return [ordered]@{
        up = $up; loading = -not $up -and "$((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State)" -eq 'Running'; url = $Url; model = $Cfg.alias; file = Split-Path $Model -Leaf
        pid = if ($s.Count) { [int]$s[0].ProcessId } else { $null }; serverRamGb = if ($s.Count) { [math]::Round(($s | Measure-Object WorkingSetSize -Sum).Sum / 1GB, 1) } else { $null }
        ramAvailableGb = [math]::Round($os.FreePhysicalMemory / 1MB, 1); gpu = Get-Gpu; energySaver = Test-EnergySaver; stopped = @(Read-Stopped); installed = (Test-Path $Strata) -and (Test-Path $Model)
    }
}

# OpenCode's config with the thinking level as its agents' default, so a session starts on it (Ctrl+T changes it there).
$ThinkLevels = @('none', 'low', 'high')
function Write-OpencodeConfig([string]$Think, [string]$File) {
    $text = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'opencode.json'))
    $text = $text.Replace('__URL__', $Url).Replace('__ALIAS__', $Cfg.alias).Replace('__KEYFILE__', $KeyFile.Replace('\', '/')).Replace('__THINK__', $Think).Replace('"__CONTEXT__"', "$($Cfg.context)").Replace('"__OUTPUT__"', "$($Cfg.maxOutput)")
    [IO.File]::WriteAllText($File, $text)
}

# OpenCode remembers the level last picked with Ctrl+T, and that beats the config. So --think is written there too,
# which also makes its window show the level. Everything else in the file is kept; one it cannot read is left alone.
function Set-RememberedLevel([string]$Think) {
    $f = Join-Path $HOME '.local\state\opencode\model.json'
    try {
        $m = if (Test-Path $f) { Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json } else { [pscustomobject]@{ recent = @(); favorite = @() } }
        if (-not $m.PSObject.Properties['variant']) { $m | Add-Member variant ([pscustomobject]@{}) }
        $m.variant | Add-Member -Force "local/$($Cfg.alias)" $Think
        New-Item -ItemType Directory -Force (Split-Path $f) | Out-Null
        [IO.File]::WriteAllText($f, ($m | ConvertTo-Json -Depth 10 -Compress))
    } catch { Write-Warning "could not set the remembered thinking level ($f): $($_.Exception.Message)" }
}

function Invoke-Code {
    # --think is taken out here; everything else is OpenCode's. Written as OpenCode's own flags are, and as client.sh takes it.
    $think = "$($Cfg.think)"; $args2 = @(); $all = @($Rest)
    for ($i = 0; $i -lt $all.Count; $i++) {
        if ($all[$i] -eq '--think') { $i++; $think = if ($i -lt $all.Count) { $all[$i] } else { '' } }
        elseif ($all[$i] -like '--think=*') { $think = $all[$i].Substring(8) }
        else { $args2 += $all[$i] }
    }
    if ($ThinkLevels -notcontains $think) { throw "--think takes one of: $($ThinkLevels -join ', ')" }
    if (Test-Health) { Show-EnergySaver } else { Invoke-Start }
    $dir = (Get-Location).Path
    if ($args2.Count -and (Test-Path $args2[0] -PathType Container)) { $dir = (Resolve-Path $args2[0]).Path; $args2 = @($args2 | Select-Object -Skip 1) }
    # This config alone: it offers no provider but the local one, so nothing typed here can leave the machine by model choice.
    $env:OPENCODE_CONFIG = Join-Path $Data "opencode-$think.json"
    Write-OpencodeConfig $think $env:OPENCODE_CONFIG
    Set-RememberedLevel $think
    # Claude Code's skills alone take about 8K of context, read again in every new session. The rest is traffic a local agent does not need.
    foreach ($n in @('CLAUDE_CODE_SKILLS', 'MODELS_FETCH', 'AUTOUPDATE', 'LSP_DOWNLOAD', 'DEFAULT_PLUGINS')) { Set-Item "env:OPENCODE_DISABLE_$n" '1' }
    Push-Location $dir
    try { & (Join-Path $Data $Cfg.opencode) @args2 } finally { Pop-Location }
}

# The server itself stays on loopback. Tailscale carries it to the tailnet only, over HTTPS, and the key is still needed.
function Invoke-Share([string]$What) {
    $ts = Get-Command tailscale -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    if (-not $ts) { $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
    if (-not (Test-Path $ts)) { throw 'Tailscale is not installed' }
    $port = [int]$Cfg.sharePort
    switch ($What) {
        'on' {
            & $ts serve --bg "--https=$port" $Url | Out-Null
            if ($LASTEXITCODE) { throw 'tailscale serve failed' }
            $name = ((& $ts status --json | Out-String | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
            Write-Host "Shared with your tailnet at https://${name}:$port (the key in $KeyFile is required)."
            Write-Host "On the other machine: bash dev-tools/local-agent/client.sh setup https://${name}:$port"
        }
        'off' { & $ts serve "--https=$port" off; if ($LASTEXITCODE) { throw 'tailscale serve failed (was it shared?)' }; Write-Host 'No longer shared.' }
        default { & $ts serve status }
    }
}

# What the task runs. `strata launch` returns once the server is up, so this stays until the server is gone:
# the task's state is then the server's, and Jarvis can read it.
function Invoke-Serve {
    New-Item -ItemType Directory -Force (Split-Path $LogFile) | Out-Null
    Set-StrataEnv
    $a = Resolve-LaunchArgs
    $ErrorActionPreference = 'Continue'
    & $Strata @a *>&1 | ForEach-Object { "$_" } | Set-Content $LogFile -Encoding UTF8
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    while (@(Get-NetTCPConnection -State Listen -LocalPort $Cfg.port -ErrorAction SilentlyContinue).Count) { Start-Sleep -Seconds 3 }
}

function Invoke-Install {
    New-Item -ItemType Directory -Force $Data, (Join-Path $Data 'logs') | Out-Null
    if (-not (Test-Path $KeyFile)) {
        $b = New-Object byte[] 24; $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $rng.Dispose()
        [IO.File]::WriteAllText($KeyFile, ([BitConverter]::ToString($b) -replace '-', '').ToLower())
        Write-Host "API key written to $KeyFile"
    }
    Write-OpencodeConfig "$($Cfg.think)" $OpencodeConfig
    Write-Host "OpenCode config: $OpencodeConfig"
    $me = Join-Path $PSScriptRoot 'local-agent.ps1'
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$me`" serve"
    # No trigger: it runs when asked. A task, so the model is not inside (and limited by) the terminal that started it.
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -Priority 5
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
    Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -Description 'Local coding model (dev-tools/local-agent), on demand' -Force | Out-Null
    Write-Host "Task '$TaskName' registered (on demand, no logon start)."
    foreach ($f in @($Strata, $Model, (Join-Path $Data $Cfg.opencode))) { if (-not (Test-Path $f)) { Write-Warning "not there yet: $f (README.md, Install)" } }
}

# The 'local-agent' command, for any terminal (termhub's New terminal list types it).
$Shim = Join-Path $HOME '.local\bin\local-agent.cmd'
function Install-Shim {
    New-Item -ItemType Directory -Force (Split-Path $Shim) | Out-Null
    [IO.File]::WriteAllText($Shim, "@powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'local-agent.ps1')`" %*`r`n")
    Write-Host "Command: $Shim"
}

# What Jarvis needs: OpenCode where termhub and the personal assistant look for it, and the local provider in
# OpenCode's own config, because a Jarvis session does not run through 'local-agent code'. A file already there is kept.
$JarvisBins = @((Join-Path $HOME '.opencode\bin\opencode.exe'), (Join-Path $HOME '.local\bin\opencode.exe')) # the second is on PATH
$JarvisConfig = Join-Path $HOME '.config\opencode\opencode.json'
$JarvisMark = Join-Path $Data 'jarvis-links.json'

function Install-Jarvis {
    $made = @()
    if (Test-Path $JarvisMark) { $a = Get-Content $JarvisMark -Raw -Encoding UTF8 | ConvertFrom-Json; $made = @($a | ForEach-Object { "$_" }) }
    foreach ($bin in $JarvisBins) {
        if (Test-Path $bin) { Write-Host "Kept: $bin"; continue }
        New-Item -ItemType Directory -Force (Split-Path $bin) | Out-Null
        New-Item -ItemType HardLink -Path $bin -Target (Join-Path $Data $Cfg.opencode) | Out-Null
        $made += $bin; Write-Host "Linked: $bin"
    }
    if ((Test-Path $JarvisConfig) -and $made -notcontains $JarvisConfig) { Write-Warning "$JarvisConfig exists and was kept; copy the 'local' provider from $OpencodeConfig into it" } else {
        $c = Get-Content $OpencodeConfig -Raw -Encoding UTF8 | ConvertFrom-Json
        # Other providers stay possible here (the model stack has cloud tiers), except OpenCode's own hosted free models:
        # they need no key, so one wrong pick would send code out. The default and the session titles are local.
        $g = [ordered]@{ '$schema' = 'https://opencode.ai/config.json'; model = $c.model; small_model = $c.small_model; share = 'disabled'; disabled_providers = @('opencode'); provider = $c.provider }
        New-Item -ItemType Directory -Force (Split-Path $JarvisConfig) | Out-Null
        [IO.File]::WriteAllText($JarvisConfig, ($g | ConvertTo-Json -Depth 12))
        if ($made -notcontains $JarvisConfig) { $made += $JarvisConfig }; Write-Host "Written: $JarvisConfig"
    }
    ConvertTo-Json -InputObject @($made) | Set-Content $JarvisMark -Encoding UTF8
}

function Invoke-Uninstall {
    Invoke-Stop
    try { Invoke-Share 'off' } catch { Write-Host 'It was not shared.' }
    if (Test-Path $JarvisMark) {
        $a = Get-Content $JarvisMark -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($f in @($a | ForEach-Object { "$_" })) { if (Test-Path $f) { Remove-Item $f; Write-Host "removed $f" } }
        Remove-Item $JarvisMark
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    foreach ($f in @($OpencodeConfig, $KeyFile, $Shim) + @($ThinkLevels | ForEach-Object { Join-Path $Data "opencode-$_.json" })) { if (Test-Path $f) { Remove-Item $f } }
    if ($Purge) {
        foreach ($d in @('engine', 'strata', 'models', 'packs', 'opencode', 'dl', 'logs', 'conversation-spill')) { $p = Join-Path $Data $d; if (Test-Path $p) { Remove-Item $p -Recurse -Force; Write-Host "removed $p" } }
    } else { Write-Host "Engine and model are still in $Data (uninstall -Purge removes them)." }
}

switch ($Verb) {
    'start' { Invoke-Start }
    'stop' { Invoke-Stop }
    'serve' { Invoke-Serve }
    'share' { Invoke-Share "$($Rest | Select-Object -First 1)" }
    'install' { Invoke-Install; Install-Shim; if ($Jarvis) { Install-Jarvis } }
    'uninstall' { Invoke-Uninstall }
    'code' { Invoke-Code }
    'logs' {
        if (Test-Path $LogFile) { Get-Content $LogFile -Tail 30 } else { Write-Host 'No log yet.' }
        Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Strata\launch\*.engine.log') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1 |
            ForEach-Object { Write-Host "--- $($_.FullName)"; Get-Content $_.FullName -Tail 30 }
    }
    'bench' {
        if (-not (Test-Health)) { Invoke-Start }
        & python -I (Join-Path $PSScriptRoot 'bench.py') --url $Url --key-file $KeyFile --model $Cfg.alias @Rest
    }
    'status' {
        $st = Get-Status
        if ($Json) { $st | ConvertTo-Json -Depth 5 -Compress }
        else {
            Write-Host "$($st.model): $(if ($st.up) { "up at $($st.url)" } elseif ($st.loading) { 'loading' } else { 'stopped' })"
            if ($st.serverRamGb) { Write-Host "  server RAM $($st.serverRamGb) GB, $($st.ramAvailableGb) GB available" }
            if ($st.gpu) { Write-Host "  GPU memory $($st.gpu.usedMiB) MiB used, $($st.gpu.freeMiB) free, $($st.gpu.tempC) C, $($st.gpu.watts) W" }
            if ($st.stopped.Count) { Write-Host "  'local-agent stop' starts again: $($st.stopped -join ', ')" }
        }
    }
    default { Get-Help $PSCommandPath }
}
