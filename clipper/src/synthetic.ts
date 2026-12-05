import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnFfmpeg } from "./ffmpeg.ts";

// A self-contained live HLS stream to record when no real source is given: a test
// pattern with the local wall-clock time burned in, so any frame of a clip shows which
// moment it captured. Served by the clipper's own HTTP server, so the recorder exercises
// the same HLS-over-HTTP path a real stream would.
export function startSyntheticSource({ dir, label }: { dir: string; label: string }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // drawtext needs a font file on Windows (no fontconfig default there).
  const font = process.platform === "win32" ? "fontfile='C\\:/Windows/Fonts/arial.ttf':" : "";
  const text = (expr: string, y: string, size: number) =>
    `drawtext=${font}text='${expr}':fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=(w-tw)/2:y=${y}`;
  const filter = [
    text("%{localtime\\:%X}", "(h-th)/2", 120),
    text(label.replaceAll(/[':\\]/g, " "), "h/2+110", 40),
  ].join(",");
  const child = spawnFfmpeg({
    label: "synthetic",
    args: [
      "-re",
      ...["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
      ...["-vf", filter],
      ...["-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-b:v", "2500k"],
      // A keyframe every 2s, like typical live sports encodes.
      ...["-g", "50", "-keyint_min", "50", "-sc_threshold", "0"],
      ...["-c:a", "aac", "-b:a", "96k"],
      ...["-f", "hls", "-hls_time", "4", "-hls_list_size", "6"],
      ...["-hls_flags", "delete_segments+omit_endlist"],
      join(dir, "index.m3u8"),
    ],
  });
  return { stop: () => child.kill() };
}
