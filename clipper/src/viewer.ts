// A standalone clip viewer: reads every match's `clips.json` under `data/clips` and the
// MP4s beside it, and serves the files from the same directory. It never reloads itself,
// so a clip plays through, and it survives clipper restarts (which lose the in-process
// list, not the files).
//
// Usage: node src/viewer.ts [port]      (default 8788)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "./server.ts";

const dataDir = join(import.meta.dirname, "..", "data");
const port = Number(process.argv[2] ?? 8788);
const clipsDir = join(dataDir, "clips");

type Entry = {
  clock?: string;
  kind?: string;
  team?: string;
  player?: string | null;
  status?: string;
  file?: string | null;
  readyAfterSecs?: number | null;
  from?: string;
  to?: string;
};

function readEntries(match: string): Entry[] {
  const file = join(clipsDir, match, "clips.json");
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Entry[];
  } catch {
    return [];
  }
}

const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function matchPages(origin: string) {
  if (!existsSync(clipsDir)) return "";
  const matches = readdirSync(clipsDir).sort();
  return matches
    .map((match) => {
      const entries = readEntries(match);
      const listed = entries.filter((e) => e.file);
      const files = readdirSync(join(clipsDir, match)).filter((f) => f.endsWith(".mp4"));
      const rows: string[] = [];

      for (const e of listed) {
        const size = statSync(join(clipsDir, match, e.file!)).size;
        const what = [e.clock, e.kind, e.team && `(${e.team})`, e.player].filter(Boolean).join(" ");
        const when = e.from && e.to ? `${e.from.slice(11, 19)}–${e.to.slice(11, 19)}Z` : "";
        rows.push(
          `<li><b>${esc(what)}</b> <small>${esc(when)} · ${(size / 1e6).toFixed(0)} MB` +
            `${e.readyAfterSecs != null ? ` · ready after ${e.readyAfterSecs}s` : ""}</small>` +
            `<br><video src="${origin}/clips/${esc(match)}/${esc(e.file!)}" controls preload="metadata" width="480"></video></li>`,
        );
      }
      // Files that aren't in the list: manual re-cuts, or clips cut before a restart.
      const listedFiles = new Set(listed.map((e) => e.file));
      for (const f of files) {
        if (listedFiles.has(f)) continue;
        const size = statSync(join(clipsDir, match, f)).size;
        rows.push(
          `<li><b>${esc(f.replace(/\.mp4$/, ""))}</b> <small>not in the clipper's list · ${(size / 1e6).toFixed(0)} MB</small>` +
            `<br><video src="${origin}/clips/${esc(match)}/${esc(f)}" controls preload="metadata" width="480"></video></li>`,
        );
      }

      return `<h2>${esc(match)}</h2><ul>${rows.join("") || "<li>No clips yet.</li>"}</ul>`;
    })
    .join("");
}

startServer({
  port,
  dataDir,
  routes: (_path, origin) => {
    const pages = matchPages(origin);
    return `<!doctype html><title>Clipper clips</title><body style="font-family:system-ui">` +
      `<p><small>read from data/clips; <a href="">reload</a> to pick up new clips</small></p>${pages}</body>`;
  },
});

console.log(`clip viewer on http://localhost:${port}`);
