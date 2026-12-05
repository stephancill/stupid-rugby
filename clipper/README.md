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
  first seen. The index sees a score 10–30s after it happens, so most of the play is in
  `before`.
- `--latency <secs>`: how far the stream runs behind real life. Calibrate once per source:
  compare the broadcast's on-screen clock with the match clock in the app.
- `--buffer 1800`: seconds of stream kept on disk. Must cover how late incidents can be listed.
- `--api https://rugby.stupidtech.net`, `--port 8787`, `--poll 5`, `--exit-after <secs>`.

Then, for the match page, put `VITE_CLIPPER_URL=http://localhost:8787` in
`web/.env.local` and run the app (`cd web && bun dev`).

Endpoints: `/` (a bare clip viewer), `/status` (recorder and buffer state, disk use),
`/matches/:id/clips` (what the match page reads), `/clips/:match/:file.mp4`.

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
