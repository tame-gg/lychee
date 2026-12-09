# Smoke test of lychee-netd's system-wide mode on Windows, driven over its named-pipe control channel
# with the Go smoke client, which is built once for the run. Run it from an elevated PowerShell: the
# helper needs an elevated administrator token. It checks that a client that connects and leaves at
# once does not upset the helper, then the Wintun adapter, the capture routes, relaying, crash
# safety, restart and quit.
#
# With -TwoNics (two uplinks, each with its own default route) it also proves the helper merges
# them: during 20 parallel downloads through the TUN every adapter takes new flows and reports
# inbound traffic, and each receives more than 1 MB.
#
# usage: native\netd\scripts\windows-smoke.ps1 [path\to\lychee-netd.exe] [-TwoNics]
param([string]$Bin = '', [switch]$TwoNics)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Bin) { $Bin = Join-Path $here '..\..\..\build\netd\win-x64\lychee-netd.exe' }
if (-not (Test-Path -LiteralPath $Bin -PathType Leaf)) {
    Write-Host "no helper at $Bin (build it with: node scripts\build-netd.mjs --target win-x64)"
    exit 2
}
$Bin = (Resolve-Path -LiteralPath $Bin).Path

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'run this from an elevated PowerShell'
    exit 2
}
$tools = @('go')
if ($TwoNics) { $tools += 'curl.exe' }
foreach ($tool in $tools) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Write-Host "$tool is not installed"; exit 2 }
}
if (Get-Process lychee-netd -ErrorAction SilentlyContinue) {
    Write-Host 'a lychee-netd is already running; quit Lychee first'
    exit 2
}

$pipeName = "lychee-netd-$($identity.User.Value)"
$pipe = "\\.\pipe\$pipeName"
$download = 'https://speed.cloudflare.com/__down?bytes=20000000'
$work = Join-Path ([IO.Path]::GetTempPath()) ('lychee-smoke-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$client = Join-Path $work 'smokeclient.exe'
$frames = Join-Path $work 'frames.log'
$script:fails = 0
$script:helper = $null
$script:session = $null

function Pass($m) { Write-Host "PASS  $m" }
function Fail($m) { Write-Host "FAIL  $m"; $script:fails++ }
function Skip($m) { Write-Host "SKIP  $m" }
$script:httpError = ''
function Http {
    try { (Invoke-WebRequest https://example.com -UseBasicParsing -TimeoutSec 10).StatusCode }
    catch { $script:httpError = $_.Exception.Message; 0 }
}
function Captured {
    @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/1', '128.0.0.0/1' -ErrorAction SilentlyContinue).Count
}
function TunAdapter { Get-NetAdapter -Name 'lychee-netd' -IncludeHidden -ErrorAction SilentlyContinue }
function CheckTunGone([string]$When) {
    if (WaitUntil 10 { -not (TunAdapter) }) { Pass "no lychee-netd adapter $When" } else { Fail "the lychee-netd adapter still exists $When" }
    if ((Captured) -eq 0) { Pass "capture routes are gone $When" } else { Fail "capture routes survived $When" }
}

# ReadShared reads a file that another process is still writing.
function ReadShared([string]$Path) {
    try {
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try { (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Dispose() }
    } catch { '' }
}
function ShowLog([string]$Path, [string]$Prefix) {
    (ReadShared $Path) -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 20 | ForEach-Object { Write-Host "      ${Prefix}: $_" }
}
# WaitUntil runs the condition every quarter second until it is true or the time is up.
function WaitUntil([int]$Seconds, [scriptblock]$Condition) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return [bool](& $Condition)
}

# The session's frames, read through the client's -summary mode (see smokeclient.go).
function Summary([int]$Skip = 0) { & $client -summary $frames $Skip 2>$null }
function Field([string]$Key, [int]$Skip = 0) {
    foreach ($line in @(Summary $Skip)) {
        $f = $line -split "`t"
        if ($f[0] -eq $Key) { return $f[1] }
    }
    return ''
}
function AdapterValue([string]$Name, [string]$Key, [int]$Skip = 0) {
    foreach ($line in @(Summary $Skip)) {
        $f = $line -split "`t"
        if ($f[0] -eq 'adapter' -and $f[1] -eq $Name) {
            foreach ($kv in $f) { if ($kv.StartsWith("$Key=")) { return [int64]$kv.Substring($Key.Length + 1) } }
        }
    }
    return [int64]0
}

# StartHelper starts the helper and waits until it listens on the pipe.
function StartHelper([string]$Log) {
    $p = Start-Process -FilePath $Bin -ArgumentList 'serve', '--control', $pipe -PassThru -NoNewWindow -RedirectStandardError $Log
    $null = $p.Handle # keeps ExitCode readable after the process exits
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if ((ReadShared $Log).Contains("listening on $pipe")) { return $p }
        if ($p.HasExited) { break }
        Start-Sleep -Milliseconds 250
    }
    ShowLog $Log 'helper'
    if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    return $null
}

function Run {
    Write-Host '== build the control client'
    Push-Location $here
    & go build -o $client smokeclient.go
    $built = $LASTEXITCODE -eq 0
    Pop-Location
    if (-not $built) { Fail 'cannot build smokeclient.go'; return }

    Write-Host "== start lychee-netd serve on $pipe"
    $script:helper = StartHelper (Join-Path $work 'helper-1.log')
    if (-not $script:helper) { Fail 'the helper did not start'; return }
    Pass 'the helper is listening on its pipe'

    Write-Host '== a client that connects and leaves at once does not upset the helper'
    try {
        $probe = New-Object IO.Pipes.NamedPipeClientStream('.', $pipeName, [IO.Pipes.PipeDirection]::InOut)
        $probe.Connect(5000)
        $probe.Dispose()
        Pass 'opened and closed the pipe without a hello'
    } catch {
        Fail "could not open the pipe: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds 1
    if ($script:helper.HasExited) { Fail "the helper exited with code $($script:helper.ExitCode)"; return }
    Pass 'the helper is still running'

    Write-Host '== hello, subscribe, list_adapters and on in one session'
    $in = Join-Path $work 'in.txt'
    Set-Content -LiteralPath $in -Value 'subscribe', 'list_adapters', 'on' -Encoding Ascii
    $script:session = Start-Process -FilePath $client -ArgumentList $pipe -PassThru -NoNewWindow `
        -RedirectStandardInput $in -RedirectStandardOutput $frames -RedirectStandardError (Join-Path $work 'client.err')
    if (-not (WaitUntil 10 { Field pid })) {
        ShowLog (Join-Path $work 'client.err') 'client'
        ShowLog $frames 'client'
        Fail 'no hello result'
        return
    }
    Pass 'the helper answered hello over the pipe'
    if (-not (WaitUntil 10 { Field listed })) { Fail 'no list_adapters result'; return }
    $nics = @(Summary | ForEach-Object { $f = $_ -split "`t"; if ($f[0] -eq 'listed_name') { $f[1] } })
    Write-Host "   usable: $($nics -join ', ')"
    Summary | ForEach-Object { $f = $_ -split "`t"; if ($f[0] -eq 'skipped') { Write-Host "   skipped $($f[1]): $($f[2])" } }

    Write-Host '== on: the adapter, the capture routes and HTTPS through the helper'
    if (WaitUntil 30 { (Field state) -eq 'on' }) {
        Pass 'merging turned on over the pipe'
    } else {
        Fail "state is $(Field state), want on $(Field state_error)"
    }
    if (TunAdapter) { Pass 'the lychee-netd adapter exists' } else { Fail 'no lychee-netd adapter' }
    if ((Captured) -eq 2) { Pass 'capture routes 0.0.0.0/1 and 128.0.0.0/1 are present' } else { Fail "capture routes: $(Captured), want 2" }
    # A new adapter takes a few seconds to come up, and the helper checks each uplink's internet first.
    if (WaitUntil 30 { (Http) -eq 200 }) {
        Pass 'HTTPS works through lychee-netd'
    } else {
        Fail "HTTPS through lychee-netd failed: $script:httpError"
        Summary | ForEach-Object { Write-Host "   $_" }
        Get-NetIPInterface -InterfaceAlias 'lychee-netd' -ErrorAction SilentlyContinue | Format-Table -AutoSize | Out-String | Write-Host
        Resolve-DnsName example.com -ErrorAction SilentlyContinue | Format-Table -AutoSize | Out-String | Write-Host
    }

    if ($TwoNics) {
        Write-Host '== two uplinks: 20 parallel downloads through the TUN'
        if ($nics.Count -lt 2) { Fail "discovery lists $($nics.Count) usable adapter(s), not 2"; return }
        Pass "discovery lists $($nics.Count) usable adapters"
        # on was sent before the internet checks finished, so autopause may start out held.
        if (WaitUntil 30 { (Field autopause) -eq 'armed' }) { Pass 'autopause is armed' } else { Fail "autopause is $(Field autopause), want armed" }
        if (WaitUntil 10 { [int](Field usable_max) -ge 2 }) {
            Pass "a stats event has adapters_usable $(Field usable_max)"
        } else {
            Fail "adapters_usable is at most $(Field usable_max), want 2 or more"
        }
        $flows0 = @{}
        $rx0 = @{}
        foreach ($n in $nics) {
            $flows0[$n] = AdapterValue $n 'total_flows'
            $rx0[$n] = [int64](Get-NetAdapterStatistics -Name $n -ErrorAction SilentlyContinue).ReceivedBytes
        }
        $mark = [int](Field lines)
        $curls = @(1..20 | ForEach-Object {
                Start-Process -FilePath 'curl.exe' -ArgumentList '-4', '-s', '-o', 'NUL', '--max-time', '20', $download -PassThru -NoNewWindow
            })
        $curls | Wait-Process -Timeout 60 -ErrorAction SilentlyContinue
        # Two more stats events, so the latest one covers the end of the downloads.
        $done = [int](Field lines)
        WaitUntil 5 { [int](Field stats $done) -ge 2 } | Out-Null
        foreach ($n in $nics) {
            $flows = AdapterValue $n 'total_flows'
            $new = $flows - $flows0[$n]
            $failed = AdapterValue $n 'failed_flows'
            $peak = AdapterValue $n 'link_in_bps_max' $mark
            $rx = [int64](Get-NetAdapterStatistics -Name $n -ErrorAction SilentlyContinue).ReceivedBytes - $rx0[$n]
            Write-Host "   ${n}: total_flows $flows (+$new during the downloads), failed_flows $failed, peak link_in_bps $peak, NIC rx +$rx bytes"
            if ($new -gt 0) { Pass "$n took $new new flows" } else { Fail "$n took no new flows (total_flows $flows)" }
            if ($peak -gt 0) { Pass "$n reported link_in_bps up to $peak" } else { Fail "$n never reported link_in_bps above 0" }
            if ($rx -gt 1000000) { Pass "$n received $rx bytes" } else { Fail "$n received only $rx bytes, want more than 1 MB" }
        }
    } else {
        Skip 'the two-uplink checks run with -TwoNics'
    }

    Write-Host '== crash: TerminateProcess must not leave the machine offline'
    Stop-Process -Id $script:helper.Id -Force
    if (-not $script:helper.WaitForExit(10000)) { Fail 'the helper survived Stop-Process -Force'; return }
    $script:helper = $null
    if (-not $script:session.WaitForExit(5000)) { Stop-Process -Id $script:session.Id -Force -ErrorAction SilentlyContinue }
    $script:session = $null
    CheckTunGone 'after the kill'
    if ((Http) -eq 200) { Pass 'internet works after the kill' } else { Fail 'no internet after the kill' }

    Write-Host '== restart, then on and quit exit cleanly'
    $script:helper = StartHelper (Join-Path $work 'helper-2.log')
    if (-not $script:helper) { Fail 'the helper did not start again'; return }
    Pass 'the helper started again on the same pipe'
    $quitLog = Join-Path $work 'quit.log'
    $q = Start-Process -FilePath $client -ArgumentList $pipe, 'on', 'quit' -PassThru -NoNewWindow -Wait `
        -RedirectStandardOutput $quitLog -RedirectStandardError "$quitLog.err"
    if ($q.ExitCode -eq 0) { Pass 'on, then quit, were answered' } else { Fail "on, then quit: $(ReadShared "$quitLog.err")" }
    if ($script:helper.WaitForExit(15000)) {
        if ($script:helper.ExitCode -eq 0) { Pass 'the helper exited 0 after quit' } else { Fail "the helper exited $($script:helper.ExitCode) after quit" }
        $script:helper = $null
    } else {
        Fail 'the helper is still running after quit'
    }
    CheckTunGone 'after quit'
}

function Cleanup {
    if ($script:session -and -not $script:session.HasExited) { Stop-Process -Id $script:session.Id -Force -ErrorAction SilentlyContinue }
    if ($script:helper -and -not $script:helper.HasExited) {
        # quit turns merging off and tears down; a kill would leave the weak-host settings to the next start.
        if (Test-Path -LiteralPath $client) {
            Start-Process -FilePath $client -ArgumentList $pipe, 'quit' -NoNewWindow -Wait `
                -RedirectStandardOutput (Join-Path $work 'cleanup.log') -RedirectStandardError (Join-Path $work 'cleanup.err')
        }
        if (-not $script:helper.WaitForExit(10000)) { Stop-Process -Id $script:helper.Id -Force -ErrorAction SilentlyContinue }
    }
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

try {
    Run
} finally {
    if ($script:fails -gt 0) {
        foreach ($log in @(Get-ChildItem -LiteralPath $work -Filter 'helper-*.log' -ErrorAction SilentlyContinue)) {
            ShowLog $log.FullName $log.BaseName
        }
    }
    Cleanup
}
Write-Host ''
if ($script:fails -eq 0) { Write-Host 'ALL CHECKS PASSED' } else { Write-Host "$($script:fails) CHECK(S) FAILED" }
exit $script:fails
