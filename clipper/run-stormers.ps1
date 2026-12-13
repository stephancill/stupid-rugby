# Runs the clipper for the live Bordeaux-Begles v Stormers match on the rugbybox HLS
# stream: mints a playlist URL, starts the clipper, and refreshes the stream session every
# 240s (the embed player refreshes every 300s; without it the URL 401s after ~10-15 min).
# Re-mints and restarts the clipper if a refresh or the recorder fails.
# Log: .\stormers-run.log.

# A flat 2-minute look-back from the moment the API reports the score, and nothing after
# it: the window is wide enough to absorb the API's usual few seconds of lag, and a report
# that is minutes late can't be compensated for anyway (a clip can only end at the report).
$Latency = 0
$Before = 120
$After = 0
$MatchId = "447f0532-c715-4f31-94ec-87b14b69618f"
$EndAfter = [DateTimeOffset]::Parse("2026-12-13T17:45:00Z")
$clipperDir = "C:\Users\axbax\environments\personal\stupid-rugby\.claude\worktrees\clipper-prototype\clipper"
$logFile = Join-Path $clipperDir "stormers-run.log"
$ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

function Log($msg) { "{0} {1}" -f (Get-Date -Format "HH:mm:ss"), $msg | Add-Content $logFile }

# Full mint: embed page -> vimpl player config -> seckyes handshake -> media playlist URL.
# Returns @{ Media; E (handshake state); Cfg }, or throws.
function Mint-Stream {
  $r = Invoke-WebRequest -Uri "https://sportsframe.me/rugby/bordeaux-begles-vs-stormers-stream-2" -UserAgent $ua -Headers @{ Referer = "https://rugbybox.me/" } -UseBasicParsing -TimeoutSec 30
  $html = $r.Content
  $pidVal = [regex]::Match($html, 'data-pid="([^"]+)"').Groups[1].Value
  $play   = [regex]::Match($html, 'data-play="([^"]+)"').Groups[1].Value
  $gc     = [regex]::Match($html, 'data-gc="([^"]+)"').Groups[1].Value
  $pldm   = [regex]::Match($html, 'data-pldm="([^"]+)"').Groups[1].Value
  $sc = ([regex]::Match($html, 'siteConfig\s*=\s*(\{.*?\})')).Groups[1].Value | ConvertFrom-Json
  $payload = [ordered]@{ pid = $pidVal; vimg = $play; player = "jw"; csrf = $sc.csrf; csrf_ip = $sc.csrf_ip; expires = $sc.sec_expires; sec_hash = $sc.sec_hash }
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
  $resp = Invoke-WebRequest -Uri "https://$pldm/vimpl/$gc" -Method Post -Body @{ payload = $b64 } -ContentType "application/x-www-form-urlencoded" -UserAgent $ua -Headers @{ Referer = "https://sportsframe.me/" } -UseBasicParsing -TimeoutSec 30
  $content = $resp.Content
  $idx = $content.IndexOf('SecKeyPlayerConfig["')
  if ($idx -lt 0) { throw "no SecKeyPlayerConfig on vimpl page" }
  $eq = $content.IndexOf('=', $idx)
  $start = $content.IndexOf('{', $eq)
  $depth = 0; $end = -1
  for ($i = $start; $i -lt $content.Length; $i++) {
    if ($content[$i] -eq '{') { $depth++ } elseif ($content[$i] -eq '}') { $depth--; if ($depth -eq 0) { $end = $i; break } }
  }
  $cfg = $content.Substring($start, $end - $start + 1) | ConvertFrom-Json
  $csrfAuth = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cfg.csrf_token))

  # initial handshake
  $hsUrl = "https://seckyes.cc?scode=$($cfg.sCode)&stream=$($cfg.strUnqId)&expires=$($cfg.expireTs)&u_id=$($cfg.device_id)&session_id=$($cfg.session_id)&host_id=$($cfg.edgeHostId)"
  $hs = Invoke-WebRequest -Uri $hsUrl -UserAgent $ua -Headers @{ "X-CSRF-Auth" = $csrfAuth; Accept = "application/json"; Referer = "https://sts.ninguno.cc/" } -UseBasicParsing -TimeoutSec 30
  $o = $hs.Content | ConvertFrom-Json
  if (-not $o.success) { throw "handshake failed: $($hs.Content)" }

  # manifest -> redirect -> variant playlist URL (the redirect target supplies the host)
  $manifest = $cfg.urlSource -replace '\\/', '/'
  $tmp = Join-Path $env:TEMP ("embed-play-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".m3u8")
  $finalUrl = curl.exe -s -L -o $tmp -w "%{url_effective}" -A $ua -e "https://sts.ninguno.cc/" $manifest
  $pl = [IO.File]::ReadAllText($tmp)
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  if (-not $pl.StartsWith("#EXTM3U")) { throw "no playlist from manifest ($finalUrl)" }
  $line = ($pl -split "`n" | Where-Object { $_ -match '^/pavel/' } | Select-Object -First 1).Trim()
  $u_ = [uri]$finalUrl
  $media = "$($u_.Scheme)://$($u_.Host)$line"

  return @{ Media = $media; E = $o; Cfg = $cfg; CsrfAuth = $csrfAuth }
}

# Session refresh, as the embed player does every refresh_after (300s) seconds.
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

# Kill any existing clipper node + orphaned ffmpeg before starting a new one.
function Stop-Clipper($nodeProc) {
  if ($nodeProc -and -not $nodeProc.HasExited) { Stop-Process -Id $nodeProc.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*clipper-prototype*" } | Stop-Process -Force -ErrorAction SilentlyContinue
}

Log "=== supervisor start ==="
$node = $null
while ([DateTimeOffset]::UtcNow -lt $EndAfter) {
  try {
    $state = Mint-Stream
    Log "minted playlist URL ok (host: $(([uri]$state.Media).Host))"
  } catch {
    Log "mint failed: $($_.Exception.Message); retrying in 60s"
    Start-Sleep -Seconds 60
    continue
  }
  Stop-Clipper $node
  $argString = "src/main.ts --match $MatchId --source `"$($state.Media)`" --referer `"https://sts.ninguno.cc/`" --user-agent `"$ua`" --latency $Latency --before $Before --after $After"
  $node = Start-Process -FilePath "node" -ArgumentList $argString -WorkingDirectory $clipperDir -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $clipperDir "stormers-node.log") -RedirectStandardError (Join-Path $clipperDir "stormers-node.err.log")
  Log "clipper started (pid $($node.Id)) with --latency $Latency --before $Before --after $After"

  # Keep the session alive; re-mint only if refreshes fail or the clipper dies.
  $failures = 0
  while ([DateTimeOffset]::UtcNow -lt $EndAfter) {
    Start-Sleep -Seconds 240
    if ($node.HasExited) { Log "clipper exited (code $($node.ExitCode)); re-minting"; break }
    $ok = Refresh-Session $state
    if ($ok) { $failures = 0; Log "session refreshed" }
    else {
      $failures++
      # A dead session shows up as the recorder restarting: check /status too.
      try {
        $s = Invoke-RestMethod -Uri "http://localhost:8787/status" -TimeoutSec 5
        if ($s.matches[0].recorder.restarts -gt 2 -and $s.matches[0].recorder.bufferedSecs -eq 0) {
          Log "recorder not buffering (restarts=$($s.matches[0].recorder.restarts)); re-minting"
          break
        }
      } catch { Log "status unavailable: $($_.Exception.Message)" }
      if ($failures -ge 3) { Log "3 refresh failures; re-minting"; break }
    }
  }
}
Stop-Clipper $node
Log "=== supervisor end (EndAfter reached) ==="
