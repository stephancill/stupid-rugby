# Mints a fresh HLS playlist URL for a rugbybox/sportsframe embed stream.
# The tokens inside expire after ~2 hours: re-run this and restart the clipper with the
# new URL when that happens.
#
# Usage: powershell -File get-stream-url.ps1 [-Slug <embed slug>]
#   Default slug: bordeaux-begles-vs-stormers-stream-2 (stream-2 is the HLS/jwplayer
#   variant; stream-1 serves CENC-encrypted DASH that this clipper's ffmpeg can't decrypt).
#
# Prints the media playlist URL on stdout. Pass it to the clipper as:
#   node src/main.ts --match <match id> --source "<url>" --referer "https://sts.ninguno.cc/" --user-agent "<UA>"

param([string]$Slug = "bordeaux-begles-vs-stormers-stream-2")

$ErrorActionPreference = "Stop"
$ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

# 1. Embed page -> player config (short-lived: ~6 min)
$r = Invoke-WebRequest -Uri "https://sportsframe.me/rugby/$Slug" -UserAgent $ua -Headers @{ Referer = "https://rugbybox.me/" } -UseBasicParsing -TimeoutSec 30
$html = $r.Content
$pidVal = [regex]::Match($html, 'data-pid="([^"]+)"').Groups[1].Value
$play   = [regex]::Match($html, 'data-play="([^"]+)"').Groups[1].Value
$gc     = [regex]::Match($html, 'data-gc="([^"]+)"').Groups[1].Value
$pldm   = [regex]::Match($html, 'data-pldm="([^"]+)"').Groups[1].Value
$sc = ([regex]::Match($html, 'siteConfig\s*=\s*(\{.*?\})')).Groups[1].Value | ConvertFrom-Json
if (-not $play) { throw "no data-play on the embed page (slug wrong?)" }

# 2. vimpl player page
$payload = [ordered]@{
  pid = $pidVal; vimg = $play; player = "jw"
  csrf = $sc.csrf; csrf_ip = $sc.csrf_ip; expires = $sc.sec_expires; sec_hash = $sc.sec_hash
}
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
$resp = Invoke-WebRequest -Uri "https://$pldm/vimpl/$gc" -Method Post -Body @{ payload = $b64 } `
  -ContentType "application/x-www-form-urlencoded" -UserAgent $ua `
  -Headers @{ Referer = "https://sportsframe.me/" } -UseBasicParsing -TimeoutSec 30
$content = $resp.Content

# 3. SecKeyPlayerConfig (brace-matched JSON after SecKeyPlayerConfig["..."]=)
$idx = $content.IndexOf('SecKeyPlayerConfig["')
if ($idx -lt 0) { throw "no SecKeyPlayerConfig on the vimpl page (bitmovin variant? try the -stream-2 slug)" }
$eq = $content.IndexOf('=', $idx)
$start = $content.IndexOf('{', $eq)
$depth = 0; $end = -1
for ($i = $start; $i -lt $content.Length; $i++) {
  if ($content[$i] -eq '{') { $depth++ }
  elseif ($content[$i] -eq '}') { $depth--; if ($depth -eq 0) { $end = $i; break } }
}
$cfg = $content.Substring($start, $end - $start + 1) | ConvertFrom-Json

# 4. Handshake at seckyes.cc (authorises the u_id for ~5 min; the player refreshes every
#    refresh_after seconds, but the minted URLs outlive it)
$csrfAuth = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cfg.csrf_token))
$hsUrl = "https://seckyes.cc?scode=$($cfg.sCode)&stream=$($cfg.strUnqId)&expires=$($cfg.expireTs)&u_id=$($cfg.device_id)&session_id=$($cfg.session_id)&host_id=$($cfg.edgeHostId)"
$hs = Invoke-WebRequest -Uri $hsUrl -UserAgent $ua `
  -Headers @{ "X-CSRF-Auth" = $csrfAuth; Accept = "application/json"; Referer = "https://sts.ninguno.cc/" } `
  -UseBasicParsing -TimeoutSec 30
$o = $hs.Content | ConvertFrom-Json
if (-not $o.success) { throw "handshake failed: $($hs.Content)" }

# 5. Manifest: 302 -> play.m3u8 (variant list). Referer must be the player host.
$manifest = $cfg.urlSource -replace '\\/', '/'
$tmp = Join-Path $env:TEMP ("embed-play-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".m3u8")
$final = curl.exe -s -L -o $tmp -w "%{url_effective}" -A $ua -e "https://sts.ninguno.cc/" $manifest
$pl = [IO.File]::ReadAllText($tmp)
Remove-Item $tmp -Force
if (-not $pl.StartsWith("#EXTM3U")) { throw "no playlist from manifest (referer check? token expired?): $final" }

# 6. First /pavel/ line = highest-bandwidth variant; its host is the redirect target.
$line = ($pl -split "`n" | Where-Object { $_ -match '^/pavel/' } | Select-Object -First 1).Trim()
$host_ = ([uri]$final).Scheme + "://" + ([uri]$final).Host
Write-Output ($host_ + $line)
