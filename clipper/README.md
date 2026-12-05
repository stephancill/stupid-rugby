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
- `--buffer 600`: seconds of stream kept on disk.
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
- **Incidents** (`src/incidents.ts`): polls `/api/matches/:id/summary` and stamps each new
  incident with the time it was first seen. Incidents on the first poll are skipped
  (before recording). Keyed `kind:team:secs`, as the match page does.
- **Clipper** (`src/clipper.ts`): waits until the recording reaches `firstSeen + after +
  latency`, then concatenates the overlapping segments and cuts the window with stream
  copy into an MP4 (`+faststart`). Clips start on the keyframe at or before the window
  (up to one keyframe interval early). Clips are listed in `data/clips/<match>/clips.json`.

## Measured (synthetic 720p 2.5 Mb/s HLS source, 4s HLS segments)

- Clip ready 8–11s after the incident was first seen with `--after 6`: the `after`
  window plus 2–5s for the segment holding its end to close. With the defaults (`--after 15`)
  expect ~17–20s plus the source's latency.
- Cutting a clip: 150–190 ms.
- Disk: ~19 MB per minute at 2.5 Mb/s (a 10-minute buffer is ~190 MB per match).
- Timing: the synthetic stream ran ~4–5s behind real time (its HLS latency); `--latency 5`
  lines clips up to the second.
