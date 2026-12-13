# Cuts a clip from a running clipper's recording buffer between two received
# wall-clock times, the same way src/clipper.ts does (concat + stream copy), without
# touching the running process. Use for incidents the API reported late.
# Usage: powershell -File recut.ps1 -From <UTC ISO> -To <UTC ISO> -Name <clip name> [-MatchId <id>] [-Port <n>]
# Writes <clipper>\data\clips\<MatchId>\<Name>.mp4 and prints its path.

param(
  [Parameter(Mandatory = $true)][string]$From,
  [Parameter(Mandatory = $true)][string]$To,
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$MatchId = "447f0532-c715-4f31-94ec-87b14b69618f",
  [int]$Port = 8787
)
$clipperDir = "C:\Users\axbax\environments\personal\stupid-rugby\.claude\worktrees\clipper-prototype\clipper"
$ff = Join-Path $clipperDir "node_modules\ffmpeg-static\ffmpeg.exe"
$segDir = Join-Path $clipperDir "data\segments\$MatchId"
$clipDir = Join-Path $clipperDir "data\clips\$MatchId"

# Stream time (secs, per the segment list) -> received wall-clock time, via the
# recorder's own bufferedFrom for the oldest segment still on disk.
$status = Invoke-RestMethod -Uri "http://localhost:$Port/status" -TimeoutSec 10
$m = $status.matches | Where-Object { $_.id -eq $MatchId }
$rows = Get-Content (Join-Path $segDir "run0.csv") | Where-Object { $_ } | ForEach-Object {
  $p = $_ -split ","
  [pscustomobject]@{ file = $p[0]; start = [double]$p[1]; end = [double]$p[2] }
} | Where-Object { Test-Path (Join-Path $segDir $_.file) }
$anchorMs = ([DateTimeOffset]::Parse($m.recorder.bufferedFrom)).ToUnixTimeMilliseconds() - $rows[0].start * 1000

$t0 = ([DateTimeOffset]::Parse($From)).ToUnixTimeMilliseconds()
$t1 = ([DateTimeOffset]::Parse($To)).ToUnixTimeMilliseconds()
$segs = $rows | Where-Object { ($anchorMs + $_.end * 1000) -gt $t0 -and ($anchorMs + $_.start * 1000) -lt $t1 }
if (-not $segs) { throw "window is not in the recording buffer" }
$firstStartMs = $anchorMs + $segs[0].start * 1000
"segments: $($segs.Count) ($($segs[0].file) .. $($segs[-1].file)); window start is $(if ($firstStartMs -gt $t0) { 'AFTER the requested start (partial)' } else { 'covered' })"

$listFile = Join-Path $clipDir "$Name.txt"
$lines = $segs | ForEach-Object { "file '$((Join-Path $segDir $_.file) -replace '\\', '/')" }
Set-Content -LiteralPath $listFile -Value $lines -Encoding ASCII

$startAt = [math]::Max(0, $t0 - $firstStartMs) / 1000
$duration = ($t1 - [math]::Max($t0, $firstStartMs)) / 1000
$out = Join-Path $clipDir "$Name.mp4"
& $ff -hide_banner -loglevel error -f concat -safe 0 -ss $startAt.ToString("0.00", [Globalization.CultureInfo]::InvariantCulture) -i $listFile -t $duration.ToString("0.00", [Globalization.CultureInfo]::InvariantCulture) -c copy -movflags +faststart -y $out 2>&1 | Out-Null
if (-not (Test-Path $out)) { throw "ffmpeg produced no file" }
"wrote $out ({0:N1} MB, {1:N1}s)" -f ((Get-Item $out).Length / 1MB), $duration
