import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFfmpeg } from "./ffmpeg.ts";
import type { SeenIncident } from "./incidents.ts";
import type { Recorder } from "./recorder.ts";

export type Clip = Omit<SeenIncident, "firstSeen" | "listedAt"> & {
  status: "waiting" | "cutting" | "ready" | "failed";
  firstSeen: string;
  listedAt: string;
  // The real-time window the clip covers (before recording latency is applied).
  from: string;
  to: string;
  // Set when the buffer didn't reach back to `from` (e.g. just after starting).
  partial: boolean;
  file: string | null;
  error: string | null;
  // From first seen to playable, and how long the cut itself took.
  readyAfterSecs: number | null;
  cutMs: number | null;
};

export type ClipSettings = {
  // Real-time seconds kept before and after the moment an incident was first seen. The
  // index sees a score 10–30s after it happens, so most of the play is in `before`.
  beforeSecs: number;
  afterSecs: number;
  // How far the recorded stream runs behind real life.
  latencySecs: number;
};

const CHECK_MS = 1000;

// Turns incidents into clips for one match: waits until the recording covers the window,
// then cuts it from the buffered segments with stream copy (starts on the keyframe at or
// before the window, so clips can begin up to one keyframe interval early).
export function createClipper({
  matchId,
  recorder,
  dir,
  settings,
}: {
  matchId: string;
  recorder: Recorder;
  dir: string;
  settings: ClipSettings;
}) {
  mkdirSync(dir, { recursive: true });
  const clips: Clip[] = [];
  const save = () => writeFileSync(join(dir, "clips.json"), JSON.stringify(clips, null, 2));

  function add({ incident }: { incident: SeenIncident }) {
    const clip: Clip = {
      ...incident,
      firstSeen: new Date(incident.firstSeen).toISOString(),
      listedAt: new Date(incident.listedAt).toISOString(),
      from: new Date(incident.firstSeen - settings.beforeSecs * 1000).toISOString(),
      to: new Date(incident.firstSeen + settings.afterSecs * 1000).toISOString(),
      status: "waiting",
      partial: false,
      file: null,
      error: null,
      readyAfterSecs: null,
      cutMs: null,
    };
    clips.push(clip);
    save();
    console.log(
      `[clips ${matchId}] ${clip.clock} ${clip.kind} (${clip.team}) ${clip.player ?? ""}: timed by ${clip.timedBy}` +
        `${clip.timedBy === "score" ? ` (listed ${Math.round((incident.listedAt - incident.firstSeen) / 1000)}s after the score changed)` : ""}` +
        `; waiting for the recording to reach ${new Date(Date.parse(clip.to) + settings.latencySecs * 1000).toLocaleTimeString()}`,
    );
  }

  async function cut({ clip }: { clip: Clip }) {
    // Where the window sits in the recording's (received) wall-clock time.
    const t0 = Date.parse(clip.from) + settings.latencySecs * 1000;
    const t1 = Date.parse(clip.to) + settings.latencySecs * 1000;
    const segs = recorder.buffered().filter((s) => s.end > t0 && s.start < t1);
    if (segs.length === 0) throw new Error("window is not in the recording buffer");
    const first = segs[0]!;
    clip.partial = first.start > t0;
    const listFile = join(dir, `${clip.key.replaceAll(":", "_")}.txt`);
    writeFileSync(
      listFile,
      segs.map((s) => `file '${s.file.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`).join("\n"),
    );
    const name = `${clip.key.replaceAll(":", "_")}.mp4`;
    const startAt = Math.max(0, t0 - first.start) / 1000;
    const duration = (t1 - Math.max(t0, first.start)) / 1000;
    const began = Date.now();
    await runFfmpeg({
      args: [
        ...["-f", "concat", "-safe", "0", "-ss", startAt.toFixed(2), "-i", listFile],
        ...["-t", duration.toFixed(2), "-c", "copy", "-movflags", "+faststart"],
        join(dir, name),
      ],
    });
    clip.cutMs = Date.now() - began;
    clip.file = name;
  }

  const timer = setInterval(async () => {
    const recordedTo = recorder.buffered().at(-1)?.end ?? 0;
    for (const clip of clips) {
      if (clip.status !== "waiting") continue;
      if (recordedTo < Date.parse(clip.to) + settings.latencySecs * 1000) continue;
      clip.status = "cutting";
      try {
        await cut({ clip });
        clip.status = "ready";
        clip.readyAfterSecs = +((Date.now() - Date.parse(clip.firstSeen)) / 1000).toFixed(1);
        console.log(
          `[clips ${matchId}] ${clip.clock} ${clip.kind} ready ${clip.readyAfterSecs}s after it was seen (cut ${clip.cutMs}ms)${clip.partial ? ", partial" : ""}`,
        );
      } catch (error) {
        clip.status = "failed";
        clip.error = (error as Error).message;
        console.error(`[clips ${matchId}] ${clip.key} failed: ${clip.error}`);
      }
      save();
    }
  }, CHECK_MS);

  return { add, clips: () => clips, stop: () => clearInterval(timer) };
}

export type Clipper = ReturnType<typeof createClipper>;
