import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnFfmpeg } from "./ffmpeg.ts";

export type Segment = {
  file: string;
  // Wall-clock time (ms) this segment's first frame was received.
  start: number;
  end: number;
  bytes: number;
};

const SEGMENT_SECS = 2;
const POLL_MS = 500;
const RESTART_MS = 3000;

// One ffmpeg process's output. Stream time restarts with each process, so each run has its
// own segment list and its own anchor.
type Run = {
  listFile: string;
  listed: number;
  firstStreamTime: number | null;
  // Wall-clock time (ms) of stream time 0, or Infinity until the first segment.
  anchor: number;
  // Segment times relative to stream time 0 of this run.
  segments: Segment[];
};

// Records a stream into a rolling buffer of short MPEG-TS segments (stream copy, so no
// re-encoding and next to no CPU), and keeps each segment's wall-clock span so a moment in
// real time can be found in the recording. When ffmpeg exits (the stream dropped, or isn't
// up yet) it is restarted; the gap simply has no segments.
//
// ffmpeg's segment list gives each segment's start/end in stream time. Stream time is
// mapped to wall-clock time with one anchor per run: the earliest (listed at − segment end)
// seen. Data can't be listed before it is received, so the minimum is the tightest
// estimate and discards the delay between a segment finishing and the list being polled.
// What the anchor can't see is how far the stream itself runs behind real life (broadcast
// and HLS latency); that is the `latencySecs` the clipper adds.
export function startRecorder({
  source,
  dir,
  bufferSecs,
  label,
  referer,
  userAgent,
}: {
  source: string;
  dir: string;
  bufferSecs: number;
  label: string;
  // Sent with every http request the recorder makes. Sources behind a hotlink check
  // (e.g. an embed player's CDN) need the player page as Referer.
  referer?: string;
  userAgent?: string;
}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const startedAt = Date.now();
  const runs: Run[] = [];
  let child: ReturnType<typeof spawnFfmpeg> | null = null;
  let stopped = false;
  let totalBytes = 0;
  let restarts = 0;

  function spawnRun() {
    const n = runs.length;
    const run: Run = {
      listFile: join(dir, `run${n}.csv`),
      listed: 0,
      firstStreamTime: null,
      anchor: Infinity,
      segments: [],
    };
    runs.push(run);
    child = spawnFfmpeg({
      label: `recorder ${label}`,
      // Log the first failure and any run that recorded something (a real dropout), not
      // every retry while the stream isn't up.
      shouldLog: () => n === 0 || run.listed > 0 || (runs[n - 1]?.listed ?? 0) > 0,
      args: [
        // Live HLS: retry dropped connections instead of ending the recording.
        ...(source.startsWith("http")
          ? [
              "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
              ...(userAgent ? ["-user_agent", userAgent] : []),
              ...(referer ? ["-headers", `Referer: ${referer}\r\n`] : []),
            ]
          : []),
        ...["-i", source],
        ...["-map", "0:v:0?", "-map", "0:a:0?", "-c", "copy"],
        ...["-f", "segment", "-segment_time", String(SEGMENT_SECS), "-reset_timestamps", "1"],
        ...["-segment_list", run.listFile, "-segment_list_type", "csv"],
        join(dir, `run${n}-%06d.ts`),
      ],
    });
    child.on("exit", () => {
      if (stopped) return;
      restarts++;
      setTimeout(() => !stopped && spawnRun(), RESTART_MS);
    });
  }
  spawnRun();

  function readRun({ run, now }: { run: Run; now: number }) {
    if (!existsSync(run.listFile)) return;
    const lines = readFileSync(run.listFile, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(run.listed)) {
      const [file, startStr, endStr] = line.split(",");
      if (!file || !startStr || !endStr) continue;
      const start = Number(startStr);
      const end = Number(endStr);
      run.firstStreamTime ??= start;
      run.anchor = Math.min(run.anchor, now - (end - run.firstStreamTime) * 1000);
      const bytes = statSync(join(dir, file), { throwIfNoEntry: false })?.size ?? 0;
      totalBytes += bytes;
      run.segments.push({
        file: join(dir, file),
        start: (start - run.firstStreamTime) * 1000,
        end: (end - run.firstStreamTime) * 1000,
        bytes,
      });
    }
    run.listed = lines.length;
  }

  const poll = setInterval(() => {
    const now = Date.now();
    const cutoff = now - bufferSecs * 1000;
    for (const run of runs) {
      readRun({ run, now });
      // Drop segments older than the buffer. (List files keep growing: a few dozen bytes
      // per segment, fine for a match.)
      while (run.segments[0] && run.anchor + run.segments[0].end < cutoff) {
        rmSync(run.segments.shift()!.file, { force: true });
      }
    }
  }, POLL_MS);

  // Buffered segments in wall-clock time, oldest first, for the clipper.
  function buffered(): Segment[] {
    return runs.flatMap((run) =>
      Number.isFinite(run.anchor)
        ? run.segments.map((s) => ({ ...s, start: run.anchor + s.start, end: run.anchor + s.end }))
        : [],
    );
  }

  function status() {
    const segs = buffered();
    const elapsedMin = (Date.now() - startedAt) / 60_000;
    return {
      source,
      running: child?.exitCode === null,
      restarts,
      startedAt: new Date(startedAt).toISOString(),
      bufferedFrom: segs[0] ? new Date(segs[0].start).toISOString() : null,
      bufferedTo: segs.at(-1) ? new Date(segs.at(-1)!.end).toISOString() : null,
      bufferedSecs: Math.round(segs.reduce((n, s) => n + (s.end - s.start), 0) / 1000),
      bufferedMB: +(segs.reduce((n, s) => n + s.bytes, 0) / 1e6).toFixed(1),
      // Disk written per minute of running, everything recorded so far.
      mbPerMinute: +(totalBytes / 1e6 / Math.max(elapsedMin, 1 / 60)).toFixed(1),
    };
  }

  function stop() {
    stopped = true;
    clearInterval(poll);
    child?.kill();
  }

  return { buffered, status, stop };
}

export type Recorder = ReturnType<typeof startRecorder>;
