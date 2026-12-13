# Records a live match from rugbybox.me's embed stream into the clipper, keeping the
# stream session alive for as long as the match runs.
#
# Usage:
#   powershell -File run-live.ps1 -MatchId <world rugby match id>
#   powershell -File run-live.ps1 -MatchId <id> -Before 120 -After 0 -Stream 2
#   powershell -File run-live.ps1 -MatchId <id> -MintOnly        # print one playlist URL
#   powershell -File run-live.ps1 -Slug bordeaux-begles-vs-stormers-stream-2 -MintOnly
#
# The embed slug comes from the match's team names, as the web app builds it
# (embedsports.me/rugby/<home>-vs-<away>-stream-<n>). Stream 2 is the AES-128 HLS variant
# that ffmpeg records; stream 1 is CENC-encrypted DASH and won't decrypt, so it's only
# tried when stream 2 isn't there.
#
# What the mint does: embed page -> vimpl player config -> seckyes handshake -> manifest
# 302 -> media playlist. Every request needs the player host as Referer and a Chrome UA.
# Manifest URLs are per-session and 401 after ~10-15 min, so this refreshes the session
# every -RefreshSecs and restarts the clipper (which also re-mints) if that fails.
#
# Log: <clipper>\live-<match id>.log. Runs until -Until (default: kickoff + 3h).

param(
  [string]$MatchId = "",
  [string]$Slug = "",
  [int]$Stream = 2,
  [string]$Before = "120",
  [string]$After = "0",
  [string]$Latency = "0",
  [string]$Api = "https://rugby.stupidtech.net",
  [int]$Port = 8787,
  [string]$Until = "",
  [int]$RefreshSecs = 240,
  [switch]$MintOnly
)

$ErrorActionPreference = "Stop"
$clipperDir = $PSScriptRoot
$ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
$logFile = Join-Path $clipperDir ("live-" + $(if ($MatchId) { $MatchId } else { "mint" }) + ".log")

function Log($msg) {
  $line = "{0} {1}" -f (Get-Date -Format "HH:mm:ss"), $msg
  $line | Add-Content $logFile
  Write-Output $line
}

# rugbybox's slug of a team name: same rules as `streamUrl` in web/src/Match.tsx (the
# "Union " prefix for UBB is dropped, diacritics stripped, everything else hyphenated).
function Get-Slug([string]$name) {
  $n = $name -replace '^Union\s+', ''
  $n = $n.Normalize([Text.NormalizationForm]::FormD)
  $sb = New-Object Text.StringBuilder
  foreach ($ch in $n.ToCharArray()) {
    if ([Globalization.CharUnicodeInfo]::GetUnicodeCategory($ch) -ne [Globalization.UnicodeCategory]::NonSpacingMark) {
      [void]$sb.Append($ch)
    }
  }
  $s = $sb.ToString().ToLowerInvariant() -replace '[^a-z0-9]+', '-'
  return $s.Trim('-')
}

function Get-EmbedBase {
  if ($Slug) {
    # Accept the full embed path too ("...-stream-2"), taking the variant from it.
    if ($Slug -match '-stream-(\d+)$') { $script:Stream = [int]$Matches[1] }
    return ($Slug -replace '-stream-\d+$', '')
  }
  $m = (Invoke-RestMethod -Uri "$Api/api/matches/$MatchId" -TimeoutSec 20).match
  return (Get-Slug $m.home.name) + "-vs-" + (Get-Slug $m.away.name)
}

function Get-KickoffEnd {
  try {
    $m = (Invoke-RestMethod -Uri "$Api/api/matches/$MatchId" -TimeoutSec 20).match
    return [DateTimeOffset]::Parse($m.kickoff).AddHours(3)
  } catch {
    Log "could not read the kickoff; defaulting to 3h from now"
    return [DateTimeOffset]::UtcNow.AddHours(3)
  }
}

# Full mint for one stream variant. Returns @{ Media; E; Cfg; CsrfAuth }.
function Mint-Stream([string]$embed) {
  $url = "https://sportsframe.me/rugby/$embed"
  $r = Invoke-WebRequest -Uri $url -UserAgent $ua -Headers @{ Referer = "https://rugbybox.me/" } -UseBasicParsing -TimeoutSec 30
  $html = $r.Content
  $pidVal = [regex]::Match($html, 'data-pid="([^"]+)"').Groups[1].Value
  $play   = [regex]::Match($html, 'data-play="([^"]+)"').Groups[1].Value
  $gc     = [regex]::Match($html, 'data-gc="([^"]+)"').Groups[1].Value
  $pldm   = [regex]::Match($html, 'data-pldm="([^"]+)"').Groups[1].Value
  if (-not $play) { throw "no player on $url (not set up, or the match is over)" }
  $sc = ([regex]::Match($html, 'siteConfig\s*=\s*(\{.*?\})')).Groups[1].Value | ConvertFrom-Json

  $payload = [ordered]@{ pid = $pidVal; vimg = $play; player = "jw"; csrf = $sc.csrf; csrf_ip = $sc.csrf_ip; expires = $sc.sec_expires; sec_hash = $sc.sec_hash }
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
  $resp = Invoke-WebRequest -Uri "https://$pldm/vimpl/$gc" -Method Post -Body @{ payload = $b64 } -ContentType "application/x-www-form-urlencoded" -UserAgent $ua -Headers @{ Referer = "https://sportsframe.me/" } -UseBasicParsing -TimeoutSec 30
  $content = $resp.Content
  $idx = $content.IndexOf('SecKeyPlayerConfig["')
  if ($idx -lt 0) { throw "no SecKeyPlayerConfig for $embed (encrypted DASH variant? try -Stream with the other number)" }
  $eq = $content.IndexOf('=', $idx)
  $start = $content.IndexOf('{', $eq)
  $depth = 0; $end = -1
  for ($i = $start; $i -lt $content.Length; $i++) {
    if ($content[$i] -eq '{') { $depth++ } elseif ($content[$i] -eq '}') { $depth--; if ($depth -eq 0) { $end = $i; break } }
  }
  $cfg = $content.Substring($start, $end - $start + 1) | ConvertFrom-Json
  $csrfAuth = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cfg.csrf_token))

  # Handshake authorises the device id; the player repeats it every refresh_after seconds.
  $hsUrl = "https://seckyes.cc?scode=$($cfg.sCode)&stream=$($cfg.strUnqId)&expires=$($cfg.expireTs)&u_id=$($cfg.device_id)&session_id=$($cfg.session_id)&host_id=$($cfg.edgeHostId)"
  $hs = Invoke-WebRequest -Uri $hsUrl -UserAgent $ua -Headers @{ "X-CSRF-Auth" = $csrfAuth; Accept = "application/json"; Referer = "https://sts.ninguno.cc/" } -UseBasicParsing -TimeoutSec 30
  $o = $hs.Content | ConvertFrom-Json
  if (-not $o.success) { throw "handshake failed: $($hs.Content)" }

  # Manifest, 302 to the variant list. The redirect target supplies the media host.
  $manifest = $cfg.urlSource -replace '\\/', '/'
  $tmp = Join-Path $env:TEMP ("embed-play-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".m3u8")
  $finalUrl = curl.exe -s -L -o $tmp -w "%{url_effective}" -A $ua -e "https://sts.ninguno.cc/" $manifest
  $pl = [IO.File]::ReadAllText($tmp)
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  if (-not $pl.StartsWith("#EXTM3U")) { throw "no playlist from the manifest ($finalUrl); referer check or expired token" }
  $line = ($pl -split "`n" | Where-Object { $_ -match '^/pavel/' } | Select-Object -First 1).Trim()
  $u = [uri]$finalUrl
  $media = "$($u.Scheme)://$($u.Host)$line"
  return @{ Media = $media; E = $o; Cfg = $cfg; CsrfAuth = $csrfAuth; Embed = $embed }
}

# The requested variant, else the other one: 2 is HLS, 1 is DASH.
function Mint-Any {
  $base = Get-EmbedBase
  $first = "$base-stream-$Stream"
  try { return Mint-Stream $first } catch {
    Log "mint failed for $first`: $($_.Exception.Message)"
    $other = 3 - $Stream
    $second = "$base-stream-$other"
    Log "trying $second"
    return Mint-Stream $second
  }
}

# Session refresh, as the embed player does every refresh_after seconds.
function Refresh-Session($state) {
  $e = $state.E
  $hsUrl = "https://seckyes.cc?scode=$($e.scode)&stream=$($state.Cfg.strUnqId)&expires=$($e.ts)&u_id=$($state.Cfg.device_id)&session_id=$($e.session_id)&host_id=$($e.host_id)"
  try {
    $hs = Invoke-WebRequest -Uri $hsUrl -UserAgent $ua -Headers @{ "X-CSRF-Auth" = $state.CsrfAuth; Accept = "application/json"; Referer = "https://sts.ninguno.cc/" } -UseBasicParsing -TimeoutSec 30
    $o = $hs.Content | ConvertFrom-Json
    if ($o.success) { $state.E = $o; return $true }
    Log "refresh unsuccessful: $($hs.Content)"
    return $false
  } catch { Log "refresh error: $($_.Exception.Message)"; return $false }
}

# Stops one clipper and the ffmpeg it started (leaving other matches' recorders alone).
function Stop-Clipper($nodeProc) {
  if ($nodeProc) {
    $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($nodeProc.Id)" -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -eq "ffmpeg.exe" }
    foreach ($k in $kids) { Stop-Process -Id $k.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not $nodeProc.HasExited) { Stop-Process -Id $nodeProc.Id -Force -ErrorAction SilentlyContinue }
  }
  Start-Sleep -Seconds 1
  # Orphans: ffmpeg from this clipper whose node parent is gone.
  Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -like "*clipper-prototype*" -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($MintOnly) {
  $state = Mint-Any
  Write-Output $state.Media
  return
}

if (-not $MatchId) { throw "-MatchId is required (or use -Slug with -MintOnly)" }
$endAfter = $null
if ($Until) { $endAfter = [DateTimeOffset]::Parse($Until) } else { $endAfter = Get-KickoffEnd }
Log ("=== run start: $MatchId, stream $Stream, --before $Before --after $After --latency $Latency, until " + $endAfter.ToString("HH:mm:ss") + "Z ===")

$node = $null
while ([DateTimeOffset]::UtcNow -lt $endAfter) {
  $state = $null
  try {
    $state = Mint-Any
    Log ("minted playlist URL ok ($($state.Embed), host $(([uri]$state.Media).Host))")
  } catch {
    Log "mint failed: $($_.Exception.Message); retrying in 60s"
    Start-Sleep -Seconds 60
    continue
  }
  Stop-Clipper $node
  $nodeArgs = "src/main.ts --match $MatchId --source `"$($state.Media)`" --referer `"https://sts.ninguno.cc/`" --user-agent `"$ua`" --api $Api --port $Port --latency $Latency --before $Before --after $After"
  $node = Start-Process -FilePath "node" -ArgumentList $nodeArgs -WorkingDirectory $clipperDir -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $clipperDir "clipper-node.log") -RedirectStandardError (Join-Path $clipperDir "clipper-node.err.log")
  Log "clipper started (pid $($node.Id)) with --before $Before --after $After --latency $Latency on port $Port"

  $failures = 0
  while ([DateTimeOffset]::UtcNow -lt $endAfter) {
    Start-Sleep -Seconds $RefreshSecs
    if ($node.HasExited) { Log "clipper exited (code $($node.ExitCode)); re-minting"; break }
    if (Refresh-Session $state) { $failures = 0; Log "session refreshed" }
    else {
      $failures++
      try {
        $s = Invoke-RestMethod -Uri "http://localhost:$Port/status" -TimeoutSec 5
        $mine = $s.matches | Where-Object { $_.id -eq $MatchId }
        if ($mine -and $mine.recorder.restarts -gt 2 -and $mine.recorder.bufferedSecs -eq 0) {
          Log "recorder not buffering (restarts=$($mine.recorder.restarts)); re-minting"
          break
        }
      } catch { Log "status unavailable: $($_.Exception.Message)" }
      if ($failures -ge 3) { Log "3 refresh failures; re-minting"; break }
    }
  }
}
Stop-Clipper $node
Log "=== run end ==="

