# clipper (prototype)

Instant highlight clips for selected matches, run locally. While a match is on it records a
stream into a rolling buffer, watches the match's incidents through the app's API, and
cuts a clip around each one as soon as the recording covers it. The match page shows a ▶
next to each incident with a clip when `VITE_CLIPPER_URL` is set.

The stream source is pluggable: any URL ffmpeg can read (HLS, DASH, a file), or
`synthetic`, a generated live HLS stream with the wall-clock time burned into every frame.
Only use sources you're licensed to record.

```sh
cd clipper && npm install    # downloads an ffmpeg binary (ffmpeg-static); FFMPEG_PATH overrides it
node src/main.ts --match <world rugby match id> [--source <url|synthetic>]
```

- More matches: repeat `--match <id> --source <url>` pairs.
- `--replay <speed>`: instead of watching live, replay a finished match's incidents at
  `speed`× (half-time skipped), to try the pipeline when nothing is live.
- `--before 45 --after 15`: seconds of real time kept around the moment an incident is
  first seen. Defaults suit a generic highlight; for a 2-minute build-up run
  `--before 120 --after 0` (see Measured for why lag isn't added to it).
- `--latency <secs>`: how far the stream runs behind real life. Calibrate once per source:
  compare the broadcast's on-screen clock with the match clock in the app.
- `--referer <url>` / `--user-agent <ua>`: sent with every request the recorder makes, for
  sources behind a hotlink check.
- `--buffer 1800`: seconds of stream kept on disk. Must cover how late incidents can be listed.
- `--api https://rugby.stupidtech.net`, `--port 8787`, `--poll 5`, `--exit-after <secs>`.

Then, for the match page, put `VITE_CLIPPER_URL=http://localhost:8787` in
`web/.env.local` and run the app (`cd web && bun dev`).

## Recording a live broadcast (`run-live.ps1`)

A source from rugbybox.me's embed needs a per-session playlist URL and a Referer, and the
session dies every ~10–15 min, so run the supervisor rather than `node src/main.ts`:

```sh
powershell -File run-live.ps1 -MatchId <id> [-Before 120] [-After 0] [-Stream 2] [-Until <ISO>]
```

It derives the embed slug from the match's team names (the app's own rule, so "Union
Bordeaux-Begles" becomes `bordeaux-begles`), mints the playlist, starts the clipper with
the given window, refreshes the session every 240s, and re-mints and restarts if a refresh
or the recorder fails. It stops at `-Until` (default: kickoff + 3h). `-MintOnly` prints a
single playlist URL instead of starting anything, and `-Slug` overrides the derived embed
path (with or without the `-stream-<n>` suffix). Logs: `live-<match>.log`.

Endpoints: `/` (a bare clip viewer), `/status` (recorder and buffer state, disk use),
`/matches/:id/clips` (what the match page reads), `/clips/:match/:file.mp4`.

`npm run view` (port 8788) serves a second viewer that reads `data/clips` from disk, so it
also lists clips cut before a restart and manual re-cuts, and it never reloads itself. The
page at `/` rebuilds from the running process's in-memory list (reloading only when
nothing is playing), so a restart empties it and the MP4s stay on disk.

## How it works

- **Recorder** (`src/recorder.ts`): ffmpeg stream-copies the source into 2s MPEG-TS
  segments (no re-encode; a few % of one core) and lists them in a CSV. Each segment's
  stream time is mapped to wall-clock time with one anchor per ffmpeg run. ffmpeg is
  restarted when it exits (stream not up yet, dropped connection); the gap has no
  segments. Segments older than `--buffer` are deleted.
- **Incidents** (`src/incidents.ts`): polls `/api/matches/:id/summary`. Incidents on the
  first poll are skipped (before recording). Keyed `kind:team:secs`, as the match page
  does. Scoring incidents are timed by the score change they account for, not by when
  they're listed: World Rugby's incident list can trail the score by minutes (a
  Premiership try was listed 13 minutes after the score had it). Scores already on the
  board at start are claimed first, so a late-listed old score gets no clip rather than a
  clip of the wrong moment. Scores sharing one change (try and conversion in one poll)
  are spread back by their match-clock gap. Cards are timed by their listing. Tests:
  `npm test`.
- **Clipper** (`src/clipper.ts`): waits until the recording reaches `firstSeen + after +
  latency`, then concatenates the overlapping segments and cuts the window with stream
  copy into an MP4 (`+faststart`). Clips start on the keyframe at or before the window
  (up to one keyframe interval early). Clips are listed in `data/clips/<match>/clips.json`.

## Measured (5 Dec 2026, synthetic 720p 2.5 Mb/s HLS source, 4s HLS segments)

Replay of England v New Zealand (13 incidents), then live URC and Premiership matches
(four at once) with incidents from the production API:

- Clip ready 7.5–11s after the incident with `--after 6`, ~19s with `--after 10`: the
  `after` window plus 2–9s for the segment holding its end to close. Add the source's
  latency for a real stream.
- Cutting a clip: 150–360 ms.
- Recorder: ~0% CPU and ~4 MB RAM per match (stream copy). The synthetic source's
  encoder is what costs CPU (~65% of one core per match); a real source doesn't need it.
- Disk: ~19 MB per minute at 2.5 Mb/s (the default 30-minute buffer is ~570 MB per match).
- Timing: the synthetic stream runs ~4–5s behind real time (its HLS latency). With
  `--latency 5` a live clip meant to cover 17:32:31–17:33:11 showed 17:32:34–17:33:13.
- What the timing can't fix: the score itself reaches the API 10–30s after the try is
  grounded, and the clock gap used for try + conversion pairs is match clock, not real
  time. `--before` has to absorb both.

## Measured (13 Dec 2026, real broadcast via rugbybox.me's `-stream-2`, 720p AES-128 HLS)

Union Bordeaux-Bègles v Stormers, recorded from the embed's player:

- The stream itself ran 16–27s behind real time, so `--latency 0` was close enough at the
  1-minute scale a clip covers.
- The API's lag is the timing question, and it is not constant: on this match the 35:57
  try was reported at 16:01:55, about 230s after it aired (15:58:05 on the broadcast),
  while the 47:20 try at 16:32 came through in a single 5s poll. Clips are therefore a
  flat 2 minutes before the report (`--before 120 --after 0`) and the window is not
  widened for lag: it absorbs the usual few seconds, and a report minutes late can't be
  compensated for at all, because the clip can only end at the report.
- Keyframe slack: the clip starts on the segment's keyframe at or before the window, so
  the two-minute clip can start a second or two early, which is what you want.
- Stream access: the manifest URL is per-session and expires in ~10–15 min, so a
  supervisor has to re-mint it and restart the clipper (240s worked). Link 2 is AES-128
  HLS and ffmpeg 6.1 records it; link 1 is CENC-encrypted DASH and doesn't decrypt.
- Reading the scoreboard out of the recording (Windows `Media.Ocr`) to trigger on the
  score instead of the API was tried and dropped: the graphic moves between halves, and
  about half the frames gave a usable clock.
