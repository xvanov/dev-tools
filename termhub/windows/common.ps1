# termhub - shared helpers for start.ps1 / update.ps1 (Windows).
#
# The two-tier layout: a persistent `sessiond` (owns the PTYs) on a loopback port,
# and a swappable `front` (UI + proxy) on one of two loopback ports. Tailscale Serve
# publishes the active front. State + pid files live in the per-user data dir and
# mirror lib/state.js / lib/paths.js so Node and PowerShell agree.

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# Runs a native command (git, tailscale, ...) and returns its exit code and output.
#
# Use this for EVERY native call in the updater, not `& git ... 2>&1` or `2>$null`.
# Under Windows PowerShell 5.1 with $ErrorActionPreference = 'Stop', any line a native
# command writes to stderr - and git writes its whole refusal there ("fatal: Not
# possible to fast-forward", "hint: Diverging branches ...") - is promoted to a
# terminating NativeCommandError the moment stderr is redirected. The update button runs
# that PowerShell, so `$pull = & git pull --ff-only 2>&1` killed update.ps1 on the very
# line that was supposed to detect the diverged history, before the heal ran. This
# helper drops to 'Continue' for the duration of the call and returns the text, so the
# caller decides what a non-zero exit means.
#
#   $r = Invoke-Native git -Arguments @('-C', $dir, 'pull', '--ff-only')
#   if ($r.Code -ne 0) { ... $r.Text ... }
function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [string[]]$Arguments = @()
  )
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $out = @()
  $err = @()
  try {
    # stdout and stderr kept apart: a command that prints warnings to stderr must not
    # corrupt the stdout it is parsed for (JSON, a rev-parse sha).
    & $Exe @Arguments 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) { $err += "$_" } else { $out += "$_" }
    }
    $code = $LASTEXITCODE
  } catch {
    $err += "$($_.Exception.Message)"
    $code = -1
  } finally {
    $ErrorActionPreference = $prev
  }
  if ($null -eq $code) { $code = -1 }
  $all = @($out + $err)
  return [pscustomobject]@{
    Code  = [int]$code
    Out   = $out                                  # stdout lines
    Lines = $all                                  # stdout then stderr, for messages
    Text  = (($all -join "`n").Trim())
    Stdout = (($out -join "`n").Trim())
  }
}

# git in a given checkout. See Invoke-Native.
function Invoke-Git {
  param(
    [Parameter(Mandatory = $true)][string]$RepoDir,
    [string[]]$Arguments = @()
  )
  return Invoke-Native git -Arguments (@('-C', $RepoDir) + $Arguments)
}

function Get-TermhubDataDir {
  if ($env:TERMHUB_DATA_DIR) { $d = $env:TERMHUB_DATA_DIR }
  else {
    $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
    $d = Join-Path $base 'termhub'
  }
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  return $d
}

function Get-NodePath {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw "node not found on PATH. Install Node.js 22.18+." }
  return $node.Source
}

# ---- tier logs --------------------------------------------------------------
# Where a tier's stdout/stderr goes.
#
# This exists because of a real outage with no evidence. Start-TermhubNode used to
# launch both tiers `-WindowStyle Hidden` with NO redirection, so a front that died
# left nothing behind at all: node exits *normally* on an uncaught exception, so
# there is no WER crash dump; nothing reaches the event log; and the data dir holds
# only a pid file naming a process that no longer exists. The only honest answer to
# "why did the front go down?" was "that is not recorded anywhere" - which is also
# the only thing the watchdog's LLM escalation would have had to work from.
#
# Deliberately plain files rather than a rotating logger: the reader is a human (or
# an agent) asking "what did it say before it died", and the two files a tier can
# write are already the whole answer.
function Get-TermhubLogDir {
  $d = Join-Path (Get-TermhubDataDir) 'logs'
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  return $d
}

# Log basename for a tier, matching the pid-file naming so the two line up:
# front.js + TERMHUB_FRONT_PORT=7000 -> 'front-7000', sessiond.js -> 'sessiond'.
function Get-TierLogName {
  param([string]$Script, [hashtable]$EnvVars)
  $base = [IO.Path]::GetFileNameWithoutExtension($Script)
  if ($EnvVars -and $EnvVars['TERMHUB_FRONT_PORT']) { return "$base-$($EnvVars['TERMHUB_FRONT_PORT'])" }
  return $base
}

# state.json -> { sessiondPort, activeFrontPort, publishPort }
function Get-TermhubState {
  $file = Join-Path (Get-TermhubDataDir) 'state.json'
  $state = [ordered]@{ sessiondPort = 7010; activeFrontPort = 7001; publishPort = 7000 }
  if (Test-Path $file) {
    try {
      $j = Get-Content $file -Raw | ConvertFrom-Json
      foreach ($k in @('sessiondPort', 'activeFrontPort', 'publishPort')) {
        if ($null -ne $j.$k) { $state[$k] = [int]$j.$k }
      }
    } catch { }
  }
  return $state
}

function Set-TermhubState {
  param([hashtable]$Patch)
  $state = Get-TermhubState
  foreach ($k in $Patch.Keys) { $state[$k] = $Patch[$k] }
  $file = Join-Path (Get-TermhubDataDir) 'state.json'
  ($state | ConvertTo-Json) | Set-Content -Path $file -Encoding ascii
  return $state
}

# Is Tailscale Serve publishing <port>?
#
# This exists because state.json records TWO different layouts identically - both
# leave activeFrontPort == publishPort:
#   single-port (start.ps1)   - front on 127.0.0.1:<port>, Serve proxies the same
#                               number to it from the tailnet IP.
#   plain HTTP  (start-http.ps1) - Serve is turned OFF for the port and the front
#                               binds the tailnet IP itself.
# Serve's own config is the only thing that tells them apart, so anything that has
# to re-bind a front must ask it rather than infer from the port numbers.
#
# Returns $true / $false, or $null when Serve could not be consulted at all
# (no tailscale on PATH, command failed, unparseable output). $null is NOT folded
# into $false on purpose: a failed probe answered as "not published" would send a
# single-port machine down the plain-HTTP path and straight into tailscaled, which
# already holds that port.
function Test-ServePublished {
  param([int]$Port)
  try {
    # Logged out (an expired node key) or stopped, Serve reports an empty config,
    # which reads as "not published" and sent restart-front down the plain-HTTP path,
    # which then threw for want of a tailnet IP and left the old front running. Not
    # Running means Serve's answer says nothing about the layout: unknown.
    $st = Invoke-Native tailscale -Arguments @('status', '--json')
    if ($st.Code -ne 0 -or (($st.Stdout | ConvertFrom-Json).BackendState -ne 'Running')) { return $null }
    $r = Invoke-Native tailscale -Arguments @('serve', 'status', '--json')
    $raw = $r.Stdout
    if ($r.Code -ne 0 -or -not $raw.Trim()) { return $null }
    $j = $raw | ConvertFrom-Json
    if (-not $j) { return $null }
    if (-not $j.TCP) { return $false }
    return ($j.TCP.PSObject.Properties.Name -contains "$Port")
  } catch { return $null }
}

# Read a "<name>.pid" file ("PID`nPORT"). Returns @{Pid;Port} or $null.
function Get-PidInfo {
  param([string]$Name)
  $file = Join-Path (Get-TermhubDataDir) "$Name.pid"
  if (-not (Test-Path $file)) { return $null }
  $lines = (Get-Content $file) | Where-Object { $_ -ne '' }
  if ($lines.Count -lt 1) { return $null }
  return @{ Pid = [int]$lines[0]; Port = if ($lines.Count -ge 2) { [int]$lines[1] } else { 0 } }
}

function Remove-PidFile {
  param([string]$Name)
  $file = Join-Path (Get-TermhubDataDir) "$Name.pid"
  Remove-Item $file -Force -ErrorAction SilentlyContinue
}

# Remove a pid file only when it names $ProcId, or names a process that is gone.
# The scripts kill things by PORT, and the pid file for a tier is not guaranteed
# to describe the process that happened to be holding that port - so clearing it
# unconditionally can erase a healthy tier's record, which is the failure this
# change exists to eliminate (lib/state.js removeOwnPidFile is the Node half).
function Remove-OwnedPidFile {
  param([string]$Name, [int]$ProcId)
  $info = Get-PidInfo $Name
  if (-not $info) { return }
  if ($info.Pid -eq $ProcId -or -not (Test-NodeAlive $info.Pid)) { Remove-PidFile $Name }
  else { Write-Host "termhub: keeping $Name.pid (pid $($info.Pid) is still alive and wasn't the one stopped)." }
}

# Record a pid file on a process's behalf. Used to REPAIR bookkeeping: a live
# sessiond found by port probe but missing its pid file (an older build claimed
# the file before binding, so a duplicate that lost the bind deleted the
# incumbent's on its way out) is still the real supervisor, and the stop/reuse
# paths need to be able to find it. Format matches lib/state.js.
function Set-PidFile {
  param([string]$Name, [int]$ProcId, [int]$Port)
  $file = Join-Path (Get-TermhubDataDir) "$Name.pid"
  "$ProcId`n$Port" | Set-Content -Path $file -Encoding ascii
}

# The 'Termhub' scheduled task is supposed to launch windows\start.ps1 (which
# brings up both tiers). install.ps1 registers it that way - but a machine
# installed BEFORE the sessiond/front split has a task that still runs
# `node server.js`, and nothing since then re-registered it. That task recreates
# the single-process squatter at every logon, so reclaiming the publish port
# during an update fixes the symptom while the cause returns on the next reboot.
# Detect it and say so. Never rewrite the task here: that needs elevation and is
# install.ps1's job, and silently re-registering a user's startup entry from a
# routine update is not this script's call to make.
function Test-TermhubTask {
  $task = $null
  try { $task = Get-ScheduledTask -TaskName 'Termhub' -ErrorAction Stop } catch { return }
  $action = (($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ').Trim()
  # start-http.ps1 is a legitimate boot script, not a stale task: it is how a
  # plain-HTTP machine is *supposed* to start (front bound to the tailnet IP, Serve
  # off). Matching only 'start\.ps1' - which "start-http.ps1" does not contain -
  # meant every start and update on such a machine printed the warning below about a
  # correctly configured task, and the remedies it names (re-run install.ps1, or
  # delete the task) would have switched the machine to single-port mode. A warning
  # that fires on a healthy machine is worse than no warning: it trains you to
  # ignore the one that matters.
  if (-not $action -or $action -match 'start\.ps1|start-http\.ps1') { return }
  Write-Host ""
  Write-Host "termhub: WARNING - the 'Termhub' logon task runs neither start.ps1 nor start-http.ps1:" -ForegroundColor Yellow
  Write-Host "termhub:   $action" -ForegroundColor Yellow
  Write-Host "termhub: that's the pre-split single-process entrypoint. It shadows sessiond, and it" -ForegroundColor Yellow
  Write-Host "termhub: will come back at the next logon. Fixing it needs ELEVATION - registering a" -ForegroundColor Yellow
  Write-Host "termhub: scheduled task is an admin operation, so a non-elevated install.ps1 skips it" -ForegroundColor Yellow
  Write-Host "termhub: (it installs the Startup-folder launcher instead and leaves this task alone)." -ForegroundColor Yellow
  Write-Host "termhub: From an ADMIN PowerShell, either re-register it:" -ForegroundColor Yellow
  Write-Host "termhub:   powershell -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'install.ps1')`"" -ForegroundColor Yellow
  Write-Host "termhub: or delete it and let the Startup launcher do the work:" -ForegroundColor Yellow
  Write-Host "termhub:   Unregister-ScheduledTask -TaskName Termhub -Confirm:`$false" -ForegroundColor Yellow
  Write-Host ""
}

# ---- ports: who is actually holding one ------------------------------------
# A pid file is a hint (it goes stale, and pids get reused). A bound socket is
# the truth, so every "is it already running?" decision below starts here.

function Get-PortListenerPid {
  param([int]$Port, [string]$Address = '127.0.0.1')
  try {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop |
      Where-Object { $_.LocalAddress -eq $Address } | Select-Object -First 1
    if ($conn) { return [int]$conn.OwningProcess }
  } catch {
    # Get-NetTCPConnection missing (older SKU / restricted host) - use netstat.
    $pattern = "^\s+TCP\s+$([regex]::Escape($Address)):$Port\s+\S+\s+LISTENING\s+(\d+)\s*$"
    $line = (& netstat -ano) | Where-Object { $_ -match $pattern } | Select-Object -First 1
    if ($line -and $line -match 'LISTENING\s+(\d+)\s*$') { return [int]$Matches[1] }
  }
  return 0
}

function Get-ProcessNameFor {
  param([int]$ProcId)
  $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
  if ($p) { return $p.ProcessName }
  return ''
}

# Every ancestor pid of $ProcId (this process by default), nearest first.
#
# update.ps1 is normally launched FROM a termhub terminal - that's the whole
# design, the front is swapped while the PTY running the script keeps going. But
# the PTY's owner is sessiond, so any code path that stops "the process on port
# N" can be pointed at this script's own supervisor. On a machine still running
# the pre-split `node server.js` that is exactly what happens: one process is the
# front, the sessiond AND the parent of this shell, and stopping it kills the
# updater mid-run (no pull, no restart, no rollback - termhub simply ends).
#
# Walking the parent chain is what makes that case detectable, so the kill can be
# refused instead of executed. The CreationDate comparison guards pid reuse: a
# "parent" that started AFTER its child is a recycled pid, not an ancestor, and
# following it would either walk into an unrelated process or loop.
function Get-AncestorPids {
  param([int]$ProcId = $PID, [int]$MaxDepth = 24)
  $out = @()
  $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcId" -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt $MaxDepth -and $cur; $i++) {
    $parentId = [int]$cur.ParentProcessId
    if (-not $parentId -or $parentId -eq [int]$cur.ProcessId) { break }
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$parentId" -ErrorAction SilentlyContinue
    if (-not $parent) { break }
    if ($parent.CreationDate -and $cur.CreationDate -and $parent.CreationDate -gt $cur.CreationDate) { break }
    $out += $parentId
    $cur = $parent
  }
  return $out
}

# Would stopping $ProcId also stop this script? (see Get-AncestorPids)
function Test-SelfAncestor {
  param([int]$ProcId)
  if (-not $ProcId) { return $false }
  if ($ProcId -eq $PID) { return $true }
  return ((Get-AncestorPids) -contains $ProcId)
}

# GET a JSON endpoint, or $null for anything that isn't a 200 with a JSON body.
function Get-JsonEndpoint {
  param([string]$Url, [int]$TimeoutSec = 3)
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec $TimeoutSec $Url
    if ($r.StatusCode -ne 200) { return $null }
    return ($r.Content | ConvertFrom-Json)
  } catch { return $null }
}

# sessiond's /api/ping identity block: entry ('sessiond' | 'server'), pid,
# commit, sessions. $null when nothing answers.
function Get-SessiondIdentity {
  param([int]$Port)
  return (Get-JsonEndpoint "http://127.0.0.1:$Port/api/ping")
}

function Format-Commit {
  param($Commit, $Dirty = $false)
  if (-not $Commit) { return 'unknown commit' }
  $short = ([string]$Commit).Substring(0, [Math]::Min(7, ([string]$Commit).Length))
  if ($Dirty -eq $true) { return "$short-dirty" }
  return $short
}

# Kill the node process holding $Port and wait for the socket to be released.
# Refuses to touch anything but node or a jarvisd front: an unrecognised listener is far more
# likely to be something else on the machine than a termhub tier, and killing
# it would be a much worse bug than the one being cleaned up.
function Clear-PortSquatter {
  param([int]$Port, [string]$Why = '')
  $procId = Get-PortListenerPid -Port $Port
  if (-not $procId) { return $true }
  $name = Get-ProcessNameFor $procId
  if ($name -ne 'node' -and -not ($name -eq 'bun' -and (Test-JarvisdFront $procId))) {
    Write-Host "termhub: 127.0.0.1:$Port held by '$name' (pid $procId) - not a termhub process, leaving it alone." -ForegroundColor Yellow
    return $false
  }
  # Never kill the process this script is running inside of. Stopping an ancestor
  # takes the shell down with it, so the caller never gets to act on the $false -
  # the update just stops, halfway, with nothing rolled back and termhub down
  # until the next logon. Refusing here turns a silent death into an error the
  # caller reports and an instruction the user can act on.
  if (Test-SelfAncestor $procId) {
    Write-Host ""
    Write-Host "termhub: pid $procId holds 127.0.0.1:$Port and is an ANCESTOR of this script - refusing to stop it." -ForegroundColor Yellow
    Write-Host "termhub: it owns the terminal this update is running in, so killing it would kill the update" -ForegroundColor Yellow
    Write-Host "termhub: mid-run (nothing pulled, nothing restarted, nothing rolled back)." -ForegroundColor Yellow
    Write-Host "termhub: re-run this from a NORMAL PowerShell window (not a termhub terminal):" -ForegroundColor Yellow
    Write-Host "termhub:   powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'update.ps1')`"" -ForegroundColor Yellow
    Write-Host ""
    return $false
  }
  $suffix = if ($Why) { " - $Why" } else { '' }
  Write-Host "termhub: stopping node pid $procId on 127.0.0.1:$Port$suffix" -ForegroundColor Yellow
  try { Stop-Process -Id $procId -Force -ErrorAction Stop }
  catch {
    Write-Host "termhub: could not stop pid $procId ($($_.Exception.Message))" -ForegroundColor Yellow
    return $false
  }
  for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-PortListenerPid -Port $Port)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  Write-Host "termhub: pid $procId is gone but 127.0.0.1:$Port is still bound." -ForegroundColor Yellow
  return $false
}

# Remove a process that is squatting the publish port, keeping the one that is
# supposed to be there.
#
# Who is allowed to hold 127.0.0.1:$PublishPort depends on the mode:
#   single-port  (activeFrontPort == publishPort) - the FRONT lives there, and
#                Tailscale Serve proxies :$PublishPort -> 127.0.0.1:$PublishPort.
#   blue/green   (activeFrontPort in 7001/7002)   - NOTHING should hold it; Serve
#                terminates the port and proxies to the front's own loopback port.
# So the decision is made on IDENTITY rather than on the mode alone: a front is
# left alone in either mode, and a `node server.js` monolith is removed in either
# mode. It's the monolith that made http://127.0.0.1:<publishPort> serve OLDER
# code than the tailnet URL for the same port, while also shadowing sessiond.
function Clear-PublishPort {
  param([int]$PublishPort, [int]$SessiondPort, [int]$ActiveFrontPort = 0)
  $procId = Get-PortListenerPid -Port $PublishPort
  if (-not $procId) { return }

  # One process holding BOTH the publish port and the sessiond port is the
  # pre-split `node server.js`, whatever it calls itself. It has to be settled
  # before either identity test below, because the monolith passes both of them:
  # it really does run a front on the publish port (entry 'front' on /api/health,
  # truthfully), and an earlier update that believed it wrote a front pid file
  # vouching for it - so on the next run the pid file says "front" too. Trusting
  # either one left the monolith standing here while Confirm-Sessiond identified
  # the SAME pid as a supervisor-shadowing squatter and stopped it, which is how
  # an update came to kill the terminal it was running in.
  $alsoSessiond = ((Get-PortListenerPid -Port $SessiondPort) -eq $procId)

  if (-not $alsoSessiond) {
    # Never touch a process a front pid file vouches for.
    foreach ($p in @(7001, 7002, $PublishPort)) {
      $f = Get-PidInfo "front-$p"
      if ($f -and $f.Pid -eq $procId) { return }
    }

    # ...nor one that identifies itself as a front (pid file lost, still the front).
    $health = Get-JsonEndpoint "http://127.0.0.1:$PublishPort/api/health"
    if ($health -and $health.self -and $health.self.entry -eq 'front') {
      Write-Host "termhub: 127.0.0.1:$PublishPort is a front (pid $($health.self.pid)) - leaving it alone."
      if ($ActiveFrontPort -eq $PublishPort -and $health.self.pid) {
        Set-PidFile -Name "front-$PublishPort" -ProcId ([int]$health.self.pid) -Port $PublishPort
      }
      return
    }
  }

  Write-Host ""
  Write-Host "termhub: 127.0.0.1:$PublishPort is bound by pid $procId, which is not a termhub front." -ForegroundColor Yellow
  Write-Host "termhub: that's the pre-split single-process entrypoint serving old code on the" -ForegroundColor Yellow
  Write-Host "termhub: publish port." -ForegroundColor Yellow
  if ($alsoSessiond) {
    Write-Host "termhub: it ALSO holds sessiond port $SessiondPort, so it owns the live terminals." -ForegroundColor Yellow
    Write-Host "termhub: stopping it ends those PTYs - they reappear in the sidebar as Restorable." -ForegroundColor Yellow
  }
  if (Clear-PortSquatter -Port $PublishPort -Why 'stale single-process termhub on the publish port') {
    # Clear the sessiond record only if it named the process just stopped. Deleting
    # a pid file that belongs to someone else is the exact bug this whole change is
    # about (see removeOwnPidFile in lib/state.js) - don't reintroduce it here.
    if ($alsoSessiond) { Remove-OwnedPidFile -Name 'sessiond' -ProcId $procId }
    # Same for a front pid file an earlier run wrote for this monolith: left
    # behind it names a dead pid, and the next run's "a pid file vouches for it"
    # check would read as a front on a port nothing is serving.
    foreach ($p in @(7001, 7002, $PublishPort)) {
      $f = Get-PidInfo "front-$p"
      if ($f -and $f.Pid -eq $procId) { Remove-PidFile "front-$p" }
    }
  }
  Write-Host ""
}

# Is a recorded pid still a live termhub tier? (guards against pid reuse) A
# tier is node.exe, or bun.exe for a front on jarvisd (TERMHUB_FRONT=jarvisd).
function Test-NodeAlive {
  param([int]$ProcId)
  if (-not $ProcId) { return $false }
  $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
  return ($p -and ($p.ProcessName -eq 'node' -or ($p.ProcessName -eq 'bun' -and (Test-JarvisdFront $ProcId))))
}

# Is this pid bun running jarvisd's front role (`bun ...\jarvisd\src\main.ts front`)?
# Only that one: the PA's jarvisd generations are bun.exe too, and never ours to stop.
function Test-JarvisdFront {
  param([int]$ProcId)
  $c = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcId" -ErrorAction SilentlyContinue
  return [bool]($c -and $c.CommandLine -match 'jarvisd[\\/]src[\\/]main\.ts"?\s+front\b')
}

# What the front tier runs (lib/launch.js: TERMHUB_FRONT in termhub\.env, the
# repo's .env or the environment). $null exe means node front.js. A jarvisd
# front without its pinned Bun falls back to node, and the plan says so.
function Get-FrontPlan {
  $json = & (Get-NodePath) (Join-Path $ProjectDir 'lib\launch.js') front --json 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $json) {
    Write-Host "termhub: lib\launch.js did not answer - starting node front.js." -ForegroundColor Yellow
    return [pscustomobject]@{ runtime = 'node'; exe = $null; args = @('front.js'); reason = 'lib\launch.js failed' }
  }
  return ($json | ConvertFrom-Json)
}

# Start the front tier the plan names, with Start-TermhubNode's env, logs and
# return value.
function Start-TermhubFront {
  param([hashtable]$EnvVars)
  $plan = Get-FrontPlan
  Write-Host "termhub: front runtime $($plan.runtime) ($($plan.reason))"
  if ($plan.runtime -eq 'jarvisd' -and $plan.exe) {
    return Start-TermhubNode -Script 'front.js' -EnvVars $EnvVars -Exe $plan.exe -Arguments @($plan.args)
  }
  return Start-TermhubNode -Script 'front.js' -EnvVars $EnvVars
}

# Launch a termhub tier (node <script>) hidden + detached, with the given env.
# Returns the spawned process. The Node process writes its own pid file, and only
# after it wins the port bind - so callers must verify it actually came up rather
# than assuming the port answering means their child is the one answering.
#
# The env vars are restored afterwards: they only exist to be inherited by the
# child, and leaving them set leaked one tier's port into the next launch from
# the same script (TERMHUB_FRONT_PORT surviving into a sessiond spawn).
#
# stdout/stderr go to <data dir>\logs\<tier>.{out,err}.log - see Get-TermhubLogDir
# for why that is not optional.
#
# -Exe/-Arguments run another program as the tier (Start-TermhubFront: bun
# running jarvisd's front); $Script still names the tier for its log.
function Start-TermhubNode {
  param([string]$Script, [hashtable]$EnvVars, [string]$Exe = '', [string[]]$Arguments = @())
  $node = if ($Exe) { $Exe } else { Get-NodePath }
  $argList = if ($Exe) { ($Arguments | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' ' } else { $Script }
  $saved = @{}
  foreach ($k in $EnvVars.Keys) {
    $saved[$k] = [Environment]::GetEnvironmentVariable($k)
    Set-Item -Path "Env:$k" -Value "$($EnvVars[$k])"
  }
  try {
    $logBase = Join-Path (Get-TermhubLogDir) (Get-TierLogName -Script $Script -EnvVars $EnvVars)
    $outLog = "$logBase.out.log"
    $errLog = "$logBase.err.log"
    # Keep exactly one previous generation. This is the whole point of rotating
    # here rather than appending: when a dead front is relaunched, the file about
    # to be truncated holds the last words of the process that just died, and the
    # relaunch is usually the moment somebody starts looking for them.
    foreach ($f in @($outLog, $errLog)) {
      if (Test-Path $f) {
        Move-Item -LiteralPath $f -Destination ($f -replace '\.log$', '.prev.log') -Force -ErrorAction SilentlyContinue
      }
    }
    try {
      $proc = Start-Process -FilePath $node -ArgumentList $argList -WorkingDirectory $ProjectDir `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
      # Touching .Handle caches it while the process is still alive, which is what
      # makes .ExitCode readable AFTER it exits. Without this, Start-Process
      # -PassThru (no -Wait) yields an object whose ExitCode reads as $null, and
      # Start-VerifiedFront's "the front exited with code ..." diagnostic - printed
      # on exactly the failure it exists to explain - came out blank.
      try { $null = $proc.Handle } catch { }
      return $proc
    } catch {
      # Logging is diagnostics, never a precondition for serving. A log file locked
      # by a tier that hasn't fully exited, or an unwritable data dir, must not be
      # the reason the machine is left with no front.
      Write-Host "termhub: could not redirect $Script output to $logBase.*.log ($($_.Exception.Message)) - starting without logs." -ForegroundColor Yellow
      $proc = Start-Process -FilePath $node -ArgumentList $argList -WorkingDirectory $ProjectDir `
        -WindowStyle Hidden -PassThru
      try { $null = $proc.Handle } catch { }
      return $proc
    }
  } finally {
    foreach ($k in $EnvVars.Keys) {
      if ($null -eq $saved[$k]) { Remove-Item -Path "Env:$k" -ErrorAction SilentlyContinue }
      else { Set-Item -Path "Env:$k" -Value $saved[$k] }
    }
  }
}

# Poll http://<address>:<port>/api/health until it returns ok:true, or timeout.
function Wait-FrontHealthy {
  param([int]$Port, [int]$TimeoutSec = 12, [string]$Address = '127.0.0.1')
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://${Address}:$Port/api/health"
      $j = $r.Content | ConvertFrom-Json
      if ($j.ok -eq $true) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 400
  }
  return $false
}

# Start a front on $Port and PROVE it: healthy, reaching sessiond, serving the
# proxied and static routes, and - the checks a plain health poll can't make - that
# the process answering is the one just spawned, running $ExpectCommit. A stale
# process that happened to own the port passes every other test.
#
# Returns the process object, or $null after cleaning up what it started. Used by
# both update paths so single-port and blue/green deploys are held to identical
# standards.
function Start-VerifiedFront {
  param(
    [int]$Port,
    [int]$SessiondPort,
    [string]$Bind = '127.0.0.1',
    [string]$ExpectCommit = '',
    [int]$TimeoutSec = 12
  )
  if (-not (Clear-PortSquatter -Port $Port -Why 'unrecorded process on the front port')) {
    Write-Host "termhub: front port $Port is occupied and could not be freed." -ForegroundColor Yellow
    return $null
  }

  Write-Host "termhub: starting front on ${Bind}:$Port -> sessiond 127.0.0.1:$SessiondPort ..."
  $proc = Start-TermhubFront -EnvVars @{
    TERMHUB_FRONT_PORT    = $Port
    TERMHUB_SESSIOND_PORT = $SessiondPort
    TERMHUB_BIND          = $Bind
  }
  $probe = if ($Bind -eq '0.0.0.0') { '127.0.0.1' } else { $Bind }

  $ok = Wait-FrontHealthy -Port $Port -TimeoutSec $TimeoutSec -Address $probe
  if (-not $ok -and $proc -and $proc.HasExited) {
    Write-Host "termhub: the front exited with code $($proc.ExitCode) (see $(Join-Path (Get-TermhubLogDir) "front-$Port.err.log"))." -ForegroundColor Yellow
  }
  if ($ok) {
    foreach ($route in @('/api/sessions', '/')) {
      try {
        $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 "http://${probe}:$Port$route"
        if ($r.StatusCode -ne 200) { Write-Host "termhub: $route -> $($r.StatusCode)" -ForegroundColor Yellow; $ok = $false }
      } catch { Write-Host "termhub: $route failed ($($_.Exception.Message))" -ForegroundColor Yellow; $ok = $false }
    }
  }
  if ($ok) {
    $ident = Get-JsonEndpoint "http://${probe}:$Port/api/health"
    if (-not $ident -or -not $ident.self) {
      Write-Host "termhub: the front did not report its identity on /api/health." -ForegroundColor Yellow
      $ok = $false
    } elseif ($proc -and $ident.self.pid -and ([int]$ident.self.pid -ne $proc.Id)) {
      Write-Host "termhub: port $Port answered by pid $($ident.self.pid), not the front just started (pid $($proc.Id))." -ForegroundColor Yellow
      $ok = $false
    } elseif ($ExpectCommit -and $ident.self.commit -and $ident.self.commit -ne $ExpectCommit) {
      Write-Host "termhub: the front runs $(Format-Commit $ident.self.commit $ident.self.dirty), expected $(Format-Commit $ExpectCommit)." -ForegroundColor Yellow
      $ok = $false
    }
  }

  if (-not $ok) { Stop-Front "front-$Port"; return $null }
  return $proc
}

# Poll sessiond's /api/ping until it answers, or timeout.
function Wait-SessiondUp {
  param([int]$Port, [int]$TimeoutSec = 12)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$Port/api/ping"
      if (($r.Content | ConvertFrom-Json).ok -eq $true) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 400
  }
  return $false
}

# Ensure a REAL sessiond is running on $Port; start it if not. Never restarts a
# live one - it owns the PTYs.
#
# This used to decide by pid file, then treat "something answered /api/ping" as
# proof of success, and both halves could lie:
#   - the pid file was absent because a duplicate that lost the port bind deleted
#     the incumbent's file on its way out, so a healthy sessiond looked stopped;
#   - the thing answering the probe was a `node server.js` (dev monolith, which
#     serves a sessiond on the same port), so an update declared sessiond healthy
#     while the sessiond it launched had already died on EADDRINUSE - and then
#     deployed a new front against a stale supervisor.
# So: identify the answerer, and after starting one, confirm the pid replying is
# the pid we spawned.
function Confirm-Sessiond {
  param([int]$Port, [int]$PublishPort = 0)

  $ident = Get-SessiondIdentity -Port $Port
  if ($ident) {
    $isMonolith = ($ident.entry -eq 'server')
    if (-not $isMonolith -and -not $ident.entry -and $PublishPort) {
      # Pre-identity build: no `entry` field to read. Discriminate the way the
      # monolith gives itself away anyway - ONE process holding both the sessiond
      # port and the publish port.
      $sPid = Get-PortListenerPid -Port $Port
      $isMonolith = ($sPid -and $sPid -eq (Get-PortListenerPid -Port $PublishPort))
    }

    if (-not $isMonolith) {
      $livePid = if ($ident.pid) { [int]$ident.pid } else { Get-PortListenerPid -Port $Port }
      Write-Host ("termhub: sessiond already running (pid $livePid, port $Port, " `
        + "$(Format-Commit $ident.commit $ident.dirty), $($ident.sessions) session(s))")
      # Repair bookkeeping if the pid file is missing or points elsewhere.
      $info = Get-PidInfo 'sessiond'
      if ($livePid -and (-not $info -or $info.Pid -ne $livePid)) {
        Write-Host "termhub: recording sessiond pid file (pid $livePid, port $Port)"
        Set-PidFile -Name 'sessiond' -ProcId $livePid -Port $Port
      }
      return $Port
    }

    Write-Host "termhub: port $Port is served by a single-process 'node server.js', not a sessiond." -ForegroundColor Yellow
    Write-Host "termhub: that shadows the real supervisor - replacing it (live PTYs end, then Restorable)." -ForegroundColor Yellow
    $squatter = Get-PortListenerPid -Port $Port
    if (-not (Clear-PortSquatter -Port $Port -Why 'dev single-process termhub shadowing sessiond')) {
      throw "port $Port is held by a process that could not be stopped; cannot start sessiond."
    }
    Remove-OwnedPidFile -Name 'sessiond' -ProcId $squatter
  } else {
    # Nobody answers. Drop a stale pid file so the failure paths below can't
    # mistake it for a live supervisor.
    $info = Get-PidInfo 'sessiond'
    if ($info -and -not (Test-NodeAlive $info.Pid)) { Remove-PidFile 'sessiond' }
  }

  Write-Host "termhub: starting sessiond on 127.0.0.1:$Port ..."
  $proc = Start-TermhubNode -Script 'sessiond.js' -EnvVars @{ TERMHUB_SESSIOND_PORT = $Port }
  if (-not (Wait-SessiondUp -Port $Port -TimeoutSec 60)) {
    $why = if ($proc -and $proc.HasExited) { " (it exited with code $($proc.ExitCode) - run 'node sessiond.js' to see why)" } else { '' }
    throw "sessiond did not come up on port $Port$why"
  }
  $ident = Get-SessiondIdentity -Port $Port
  if (-not $ident) { throw "sessiond answered the liveness probe but not the identity probe on port $Port." }
  if ($proc -and $ident.pid -and ([int]$ident.pid -ne $proc.Id)) {
    throw ("port $Port is answered by pid $($ident.pid), not the sessiond just started (pid $($proc.Id)). " `
      + "Something else owns the port - refusing to continue.")
  }
  Write-Host "termhub: sessiond up (pid $($ident.pid), $(Format-Commit $ident.commit $ident.dirty))"
  return $Port
}

# Stop a front identified by its pid file name, and clear the file.
function Stop-Front {
  param([string]$Name)
  $info = Get-PidInfo $Name
  if ($info -and (Test-NodeAlive $info.Pid)) {
    try { Stop-Process -Id $info.Pid -Force -ErrorAction Stop } catch { }
  }
  Remove-PidFile $Name
}

# ---- a diverged branch that is safe to reset --------------------------------
#
# The exact counterpart of heal_diverged_history() in linux/update.sh; that file
# carries the long writeup and this must not drift from it.
#
# A --ff-only pull that refuses is either (a) upstream history rewritten and
# force-pushed from another machine, leaving this checkout holding patch-identical
# twins of upstream commits under stale shas - nothing of its own, nothing at risk,
# and yet permanently unable to update again; or (b) real unpushed commits, or a
# dirty tree, either of which a reset would destroy. Only (a) is healed.
#
# The question that separates them is `git log --cherry-pick --right-only
# <upstream>...HEAD`: local commits whose PATCH appears nowhere upstream. It compares
# patch-ids, so it sees through the rewritten shas, dates and author lines that made
# the two histories look unrelated. Empty means the local lineage is a duplicate and
# resetting onto upstream loses nothing.
#
# Lives here rather than in update.ps1 so it can be dot-sourced and tested without
# running an update - which is the only way the Windows half of this gets exercised
# at all, since the fleet's other machines are Linux.
#
# Returns $true when HEAD now equals upstream. Callers should still CHECK that with
# git rather than trusting the boolean: a PowerShell function returns everything that
# reached the pipeline, so one stray line would turn a refusal into a "success".
function Repair-DivergedHistory {
  param([Parameter(Mandatory = $true)][string]$RepoDir)

  $say = { param($m) Write-Host "termhub update: $m" }

  # `git rev-parse @{u}` is EXPECTED to fail when no upstream is set, and a native
  # command's failure is a throw under some PowerShell configurations - so this one
  # call is wrapped rather than relying on $LASTEXITCODE alone.
  $upstream = $null
  $r = Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
  $upstream = if ($r.Code -eq 0) { $r.Stdout } else { $null }
  if (-not $upstream) {
    & $say "no upstream is configured for this branch, so there is nothing to reset onto."
    return $false
  }
  $upstream = "$upstream".Trim()

  # Dirty first: it needs no network and disqualifies the heal on its own.
  $dirty = $null
  $dirty = (Invoke-Git -RepoDir $RepoDir -Arguments @('status', '--porcelain')).Stdout
  if ($dirty) {
    & $say "the working tree has local changes, which is enough on its own to make the"
    & $say "pull fail. Commit or stash them, then update again."
    return $false
  }

  # left = upstream-only (behind), right = HEAD-only (ahead). Matched as a whole
  # string rather than cast: git printing anything unexpected must read as "cannot
  # judge", never as a zero that waves the reset through.
  $counts = ''
  $r = Invoke-Git -RepoDir $RepoDir -Arguments @('rev-list', '--left-right', '--count', "$upstream...HEAD")
  if ($r.Code -eq 0) { $counts = $r.Stdout }
  if ($counts -notmatch '^\s*(\d+)\s+(\d+)\s*$') {
    & $say "could not compare HEAD with $upstream, so the divergence cannot be judged."
    return $false
  }
  $behind = [int]$Matches[1]
  $ahead  = [int]$Matches[2]

  # Only a genuine divergence is in scope. Behind-only or ahead-only means the pull
  # failed for a reason this cannot see - no network, credentials, a hook - and a
  # `git reset --hard` fired by a flaky connection is the disaster to avoid here.
  if ($ahead -eq 0 -or $behind -eq 0) {
    & $say "HEAD is not diverged from $upstream (behind $behind, ahead $ahead), so the"
    & $say "pull failed for some other reason - check its output above."
    return $false
  }

  $unique = @()
  $r = Invoke-Git -RepoDir $RepoDir -Arguments @('log', '--cherry-pick', '--right-only', '--oneline', "$upstream...HEAD")
  if ($r.Code -eq 0) { $unique = @($r.Lines | Where-Object { $_ }) }
  if ($unique.Count -gt 0) {
    & $say "history diverged from $upstream AND these local commits exist nowhere upstream:"
    foreach ($line in $unique) { Write-Host "termhub update:     $line" }
    & $say "resetting would destroy them, so nothing was changed. Push them (or drop"
    & $say "them deliberately), then update again."
    return $false
  }

  $before = (Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', '--short', 'HEAD')).Stdout
  & $say "history diverged from $upstream ($behind upstream, $ahead local), but every"
  & $say "local commit already exists upstream as an equivalent patch - upstream was"
  & $say "rewritten and force-pushed from elsewhere. Resetting onto $upstream."

  # Keep the pre-reset lineage reachable: a human's record, and - load-bearing - it
  # keeps the updater's rollback ref a referenced object instead of an unreachable
  # one partway through the update that may still need it. Force, so these do not
  # accumulate one per heal.
  $null = Invoke-Git -RepoDir $RepoDir -Arguments @('branch', '--force', 'termhub-pre-reset', 'HEAD')
  $null = Invoke-Git -RepoDir $RepoDir -Arguments @('reset', '--hard', $upstream)

  $now = (Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', 'HEAD')).Stdout
  $want = (Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', $upstream)).Stdout
  if (-not $now -or $now -ne $want) {
    & $say "the reset onto $upstream did not take; the checkout is as it was."
    return $false
  }
  & $say "was $before, now $("$now".Substring(0,7)) - the previous lineage is kept on branch"
  & $say "'termhub-pre-reset' if you want to look at it."
  return $true
}

# ---------------------------------------------------------------------------
# Keeping uncommitted work through an update.
#
# A dirty tree used to be a hard stop. `git pull --ff-only` refuses it, and
# Repair-DivergedHistory refuses to reset it, so the update failed for as long as the
# checkout held ANY uncommitted edit - which on a machine being actively developed is
# most of the time. The button then failed every press, which is the one thing it must
# not do. The working tree belongs to the person (or the agent) editing it, not to the
# updater, so the update sets it aside around the pull and puts it back afterwards.
#
# Stash, not reset: a stash is a reversible commit, and nothing is dropped unless it
# re-applied cleanly. A stash that will not re-apply stays in the list, and the message
# says where it is.

# Sets the stash aside if the tree is dirty.
#   $true  - changes were stashed; the caller must Restore-LocalChanges later
#   $false - the tree was clean; nothing to restore
#   $null  - the tree is dirty but could not be stashed; the caller must not continue
function Save-LocalChanges {
  param([Parameter(Mandatory = $true)][string]$RepoDir, [Parameter(Mandatory = $true)][string]$Why)

  $status = Invoke-Git -RepoDir $RepoDir -Arguments @('status', '--porcelain')
  if ($status.Code -ne 0) {
    Write-Host "termhub update: could not read git status - nothing was changed." -ForegroundColor Yellow
    return $null
  }
  if (-not $status.Stdout) { return $false }

  $before = (Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', '-q', '--verify', 'refs/stash')).Stdout
  Write-Host "termhub update: setting your uncommitted changes aside for the update (git stash) ..."
  $null = Invoke-Git -RepoDir $RepoDir -Arguments @('stash', 'push', '--include-untracked', '--quiet', '-m', "termhub update: $Why")
  $after = (Invoke-Git -RepoDir $RepoDir -Arguments @('rev-parse', '-q', '--verify', 'refs/stash')).Stdout
  if (-not $after -or $after -eq $before) {
    Write-Host "termhub update: could not stash the uncommitted changes - nothing was changed." -ForegroundColor Yellow
    return $null
  }
  return $true
}

# Puts the stash back on whatever HEAD is now. Returns $true when it applied cleanly.
# On failure the stash is left in the list (git keeps it on a conflicted pop) and the
# tree may hold conflict markers - the caller reports that, it does not retry.
function Restore-LocalChanges {
  param([Parameter(Mandatory = $true)][string]$RepoDir)

  $pop = Invoke-Git -RepoDir $RepoDir -Arguments @('stash', 'pop', '--quiet')
  if ($pop.Code -eq 0) {
    Write-Host "termhub update: your uncommitted changes are back in place."
    return $true
  }
  Write-Host "termhub update: your uncommitted changes did NOT re-apply cleanly on the new commit." -ForegroundColor Yellow
  Write-Host "termhub update: they are still in the stash list (git stash list). Resolve with" -ForegroundColor Yellow
  Write-Host "termhub update: 'git status' + 'git stash pop', or 'git stash show -p' to read them." -ForegroundColor Yellow
  return $false
}

# `git reset --hard` for the rollback paths. It silently destroys every uncommitted
# edit to a tracked file, so any dirty tree is stashed first, and the stash is put back
# on the rolled-back commit if it applies there.
function Reset-TreeTo {
  param([Parameter(Mandatory = $true)][string]$RepoDir, [Parameter(Mandatory = $true)][string]$Rev)

  $stashed = Save-LocalChanges -RepoDir $RepoDir -Why "pre-rollback to $($Rev.Substring(0, [Math]::Min(7, $Rev.Length)))"
  # Dirty but un-stashable: refuse the reset rather than destroy the edits it would drop.
  if ($null -eq $stashed) { return $false }
  $ok = ((Invoke-Git -RepoDir $RepoDir -Arguments @('reset', '--hard', $Rev)).Code -eq 0)
  if ($stashed -eq $true) { Restore-LocalChanges -RepoDir $RepoDir | Out-Null }
  return $ok
}
