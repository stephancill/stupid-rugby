import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";

// FFMPEG_PATH wins so a system ffmpeg can be used; otherwise the binary ffmpeg-static
// downloads into node_modules.
export const FFMPEG =
  process.env.FFMPEG_PATH ?? (ffmpegStatic as unknown as string | null) ?? "ffmpeg";

// Long-running ffmpeg (recorder, synthetic source). stderr is kept as a short tail for
// error reports; ffmpeg writes its progress there, so it is never logged wholesale.
// `shouldLog` lets a caller that restarts ffmpeg keep repeated failures out of the log.
export function spawnFfmpeg({
  args,
  label,
  shouldLog = () => true,
}: {
  args: string[];
  label: string;
  shouldLog?: () => boolean;
}) {
  const child = spawn(FFMPEG, ["-hide_banner", "-loglevel", "warning", ...args], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let tail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-2000);
  });
  child.on("exit", (code, signal) => {
    if (signal === "SIGTERM" || signal === "SIGKILL" || !shouldLog()) return;
    console.error(`[${label}] ffmpeg exited (${code ?? signal})${tail ? `:\n${tail.trim()}` : ""}`);
  });
  return child;
}

// One-shot ffmpeg (clip cuts). Resolves when it exits 0.
export function runFfmpeg({ args }: { args: string[] }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`)),
    );
  });
}
