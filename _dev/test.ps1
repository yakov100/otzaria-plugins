<#
  Runs every test suite headlessly and reports one verdict.

  The suites are HTML pages that write their result into the DOM, so this
  starts the static server, loads each page in headless Edge with --dump-dom,
  and reads the finished markup back. That is the whole trick: no test runner,
  no Node, no browser automation protocol - just the page's own output.

  Exit code 0 means every suite passed; 1 means at least one did not, which is
  what a CI step or a pre-publish check wants.

  Usage (from a plain terminal the execution policy usually needs the flag):
    powershell -ExecutionPolicy Bypass -File _dev\test.ps1
    powershell -ExecutionPolicy Bypass -File _dev\test.ps1 -Only e2e
    powershell -ExecutionPolicy Bypass -File _dev\test.ps1 -KeepServer
    powershell -ExecutionPolicy Bypass -File _dev\test.ps1 -Only e2e -Hours 0,2,9,14,22,23

  -Hours re-runs a suite once per hour given, forcing the seeded seder hours to
  that time of day. The e2e seed places seder A around "now", so a number of
  assertions depend on what o'clock it is - twice already a scenario passed all
  day and failed for one hour of it, and both times it looked like a plugin
  fault. A green run at 0, 2, 9, 14, 22 and 23 covers every branch the seed has.
#>
param(
    [string]$Root       = (Join-Path $PSScriptRoot '..\seder-tracker'),
    [int]   $Port       = 8099,
    [string]$Only       = '',
    [string]$Hours      = '',
    [switch]$KeepServer,
    [switch]$Verbose
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path $Root).Path

# -Hours arrives as one string under `powershell -File` ("0,9,14" is not a
# PowerShell expression there, and [int[]] turned it into the single number
# 91423 - which the page then ignored and ran at the real hour, reporting
# green). Split it here and refuse anything that is not an hour.
$hourList = @()
if ($Hours -ne '') {
    foreach ($h in ($Hours -split '[,\s]+')) {
        if ($h -eq '') { continue }
        if ($h -notmatch '^\d{1,2}$' -or [int]$h -gt 23) {
            Write-Host "Bad hour '$h' in -Hours: use whole hours 0-23, comma-separated (e.g. -Hours 0,9,14,23)." -ForegroundColor Red
            exit 1
        }
        $hourList += [int]$h
    }
}

$edge = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $edge) {
    Write-Host "Microsoft Edge not found - cannot run the suites headlessly." -ForegroundColor Red
    exit 1
}

# Each suite prints its own tally; the pattern is what this script looks for.
# `budget` is the virtual-time allowance: the e2e run reloads the plugin once
# per scenario, so it needs far more than the unit pages.
$suites = @(
    @{ name = 'hebcal'; page = '_hebcal_test.html'; budget = 15000 },
    @{ name = 'calc';   page = '_calc_test.html';   budget = 15000 },
    @{ name = 'model';  page = '_model_test.html';  budget = 20000 },
    @{ name = 'reminder'; page = '_reminder_test.html'; budget = 20000 },
    @{ name = 'e2e';    page = '_e2e_test.html';    budget = 180000 }
)
if ($Only) { $suites = $suites | Where-Object { $_.name -eq $Only } }
if (-not $suites) { Write-Host "No suite named '$Only'." -ForegroundColor Red; exit 1 }

# ---------------------------------------------------------------- the server
function Test-Server { try { $null = Invoke-WebRequest "http://localhost:$Port/" -UseBasicParsing -TimeoutSec 2; $true } catch { $false } }

$startedServer = $false
if (-not (Test-Server)) {
    Start-Process powershell -ArgumentList @(
        '-ExecutionPolicy', 'Bypass', '-NoProfile', '-File', (Join-Path $PSScriptRoot 'serve.ps1'),
        '-Root', $Root, '-Port', $Port
    ) -WindowStyle Hidden
    $startedServer = $true
    $deadline = (Get-Date).AddSeconds(15)
    while (-not (Test-Server) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    if (-not (Test-Server)) { Write-Host "Server did not come up on port $Port." -ForegroundColor Red; exit 1 }
}

$profileDir = Join-Path $env:TEMP ("otztest-" + [guid]::NewGuid().ToString('N').Substring(0, 8))

function Invoke-Suite($suite, $hour) {
    $url = "http://localhost:$Port/$($suite.page)"
    if ($hour -ge 0) { $url += "?hour=$hour" }
    # Start-Process with file redirection, not `& edge ... 2>$null`: Edge chatters
    # on stderr about unrelated component updates, and PowerShell turns a native
    # command's stderr into an ErrorRecord that stops the script under
    # $ErrorActionPreference = 'Stop'. Redirecting to a file keeps the two streams
    # apart and leaves the exit path to us.
    # Named by port as well: two runs of the same suite side by side (two
    # terminals, two agents) used to write over each other's output.
    $outFile = Join-Path $env:TEMP ("otztest-" + $suite.name + "-" + $Port + ".html")
    $errFile = Join-Path $env:TEMP ("otztest-" + $suite.name + "-" + $Port + ".err")
    $p = Start-Process -FilePath $edge -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $outFile -RedirectStandardError $errFile `
        -ArgumentList @(
            '--headless=new', '--disable-gpu', '--hide-scrollbars',
            "--virtual-time-budget=$($suite.budget)",
            "--user-data-dir=$profileDir", '--dump-dom', $url
        )
    # The budget is virtual time, not wall time; give the process a real ceiling
    # so a hung page cannot stall the whole run.
    if (-not $p.WaitForExit([int]($suite.budget * 1.5) + 30000)) {
        try { $p.Kill() } catch {}
        return @{ ok = $false; pass = 0; fail = 0; note = 'timed out'; lines = @() }
    }
    $dom = if (Test-Path $outFile) { Get-Content $outFile -Raw -Encoding UTF8 } else { '' }
    Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue

    # Suites report "<n> pass, <m> fail"; hebcal prefixes it with its own word.
    $m = [regex]::Match($dom, '(\d+)\s*pass,\s*(\d+)\s*fail')
    if (-not $m.Success) {
        return @{ ok = $false; pass = 0; fail = 0; note = 'no result line in the page - it did not finish'; lines = @() }
    }
    # Anchored to a line start or a tag boundary. Without that the pattern also
    # matches the harness's own source, which the dumped DOM contains - the page
    # ships the script that prints the word FAIL.
    $failures = [regex]::Matches($dom, '(?m)(?:^|>)FAIL\s+([^<\r\n]+)') |
                ForEach-Object { $_.Groups[1].Value.Trim() }
    return @{
        ok    = ([int]$m.Groups[2].Value -eq 0)
        pass  = [int]$m.Groups[1].Value
        fail  = [int]$m.Groups[2].Value
        note  = ''
        lines = $failures
    }
}

# ------------------------------------------------------------------ run them
Write-Host ""
Write-Host "  seder-tracker test run" -ForegroundColor Cyan
Write-Host "  $Root"
Write-Host ""

$allOk = $true
$totalPass = 0
$totalFail = 0

# Without -Hours every suite runs once, at whatever time it is now. The sentinel
# is -1 rather than $null: `foreach ($x in $null)` iterates zero times in
# PowerShell 5.1, which silently ran no suites at all.
$runs = if ($hourList.Count) { $hourList } else { @(-1) }

# The cleanup is in a finally so that Ctrl+C halfway through a run does not
# leave the server holding the port and the Edge profile on disk.
try {
foreach ($s in $suites) {
  foreach ($hour in $runs) {
    $label = if ($hour -lt 0) { $s.name } else { "$($s.name) @$('{0:00}' -f $hour)" }
    Write-Host ("  {0,-12} " -f $label) -NoNewline
    $r = Invoke-Suite $s $hour
    $totalPass += $r.pass
    $totalFail += $r.fail
    if ($r.ok) {
        Write-Host ("{0,4} pass" -f $r.pass) -ForegroundColor Green
    } else {
        $allOk = $false
        if ($r.note) { Write-Host $r.note -ForegroundColor Red }
        else { Write-Host ("{0,4} pass, {1} FAIL" -f $r.pass, $r.fail) -ForegroundColor Red }
        foreach ($line in $r.lines) { Write-Host "               $line" -ForegroundColor Red }
    }
    if ($Verbose -and $r.ok) { Write-Host "               (page: $($s.page))" -ForegroundColor DarkGray }
  }
}
} finally {
    Remove-Item $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    if ($startedServer -and -not $KeepServer) {
        # The exact port, as a whole argument: "*8099*" also matched 18099.
        Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
            Where-Object { $_.CommandLine -like '*serve.ps1*' -and $_.CommandLine -match "-Port\s+$Port(\s|$)" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}

Write-Host ""
if ($allOk) {
    Write-Host "  $totalPass assertions, all passing." -ForegroundColor Green
    Write-Host ""
    exit 0
} else {
    Write-Host "  $totalPass passing, $totalFail failing." -ForegroundColor Red
    Write-Host ""
    exit 1
}
