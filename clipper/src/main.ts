import { join } from "node:path";
import { parseArgs } from "node:util";
import { createClipper, type Clipper } from "./clipper.ts";
import { watchLive, watchReplay } from "./incidents.ts";
import { startRecorder, type Recorder } from "./recorder.ts";
import { startServer } from "./server.ts";
import { startSyntheticSource } from "./synthetic.ts";

const { values } = parseArgs({
  options: {
    match: { type: "string", multiple: true },
    source: { type: "string", multiple: true },
    replay: { type: "string" },
    api: { type: "string", default: "https://rugby.stupidtech.net" },
    port: { type: "string", default: "8787" },
    before: { type: "string", default: "45" },
    after: { type: "string", default: "15" },
    latency: { type: "string", default: "0" },
    buffer: { type: "string", default: "1800" },
    poll: { type: "string", default: "5" },
    referer: { type: "string" },
    "user-agent": { type: "string" },
    "exit-after": { type: "string" },
  },
});

const matchIds = values.match ?? [];
if (matchIds.length === 0) {
  console.error(
    "usage: node src/main.ts --match <id> [--source <hls url|synthetic>] [--match <id> --source …]\n" +
      "       [--replay <speed>] [--before 45] [--after 15] [--latency 0] [--buffer 1800] [--port 8787]\n" +
      "       [--referer <url>] [--user-agent <ua>]   # sent with every http request (hotlink checks)",
  );
  process.exit(1);
}

const port = Number(values.port);
const settings = {
  beforeSecs: Number(values.before),
  afterSecs: Number(values.after),
  latencySecs: Number(values.latency),
};
const bufferSecs = Number(values.buffer);
if (bufferSecs < settings.beforeSecs + settings.afterSecs + settings.latencySecs + 30) {
  console.error("--buffer must cover --before + --after + --latency with 30s to spare");
  process.exit(1);
}
const dataDir = join(import.meta.dirname, "..", "data");

type Watched = {
  matchId: string;
  title: string;
  phase: string;
  recorder: Recorder;
  clipper: Clipper;
  stops: (() => void)[];
};
const watched: Watched[] = [];

for (const [i, matchId] of matchIds.entries()) {
  const sourceArg = values.source?.[i] ?? "synthetic";
  const stops: (() => void)[] = [];
  let source = sourceArg;
  if (sourceArg === "synthetic") {
    const synthetic = startSyntheticSource({
      dir: join(dataDir, "synthetic", matchId),
      label: matchId.slice(0, 8),
    });
    stops.push(synthetic.stop);
    source = `http://localhost:${port}/synthetic/${matchId}/index.m3u8`;
  }
  const recorder = startRecorder({
    source,
    dir: join(dataDir, "segments", matchId),
    bufferSecs,
    label: matchId.slice(0, 8),
    referer: values.referer,
    userAgent: values["user-agent"],
  });
  stops.push(recorder.stop);
  const clipper = createClipper({
    matchId,
    recorder,
    dir: join(dataDir, "clips", matchId),
    settings,
  });
  stops.push(clipper.stop);
  const entry: Watched = { matchId, title: matchId, phase: "?", recorder, clipper, stops };
  watched.push(entry);

  const onMatch = (m: { phase: string; home: { name: string }; away: { name: string } }) => {
    entry.title = `${m.home.name} v ${m.away.name}`;
    entry.phase = m.phase;
  };
  const onIncident = (incident: Parameters<Clipper["add"]>[0]["incident"]) =>
    clipper.add({ incident });
  // A synthetic source needs a few seconds before the first HLS segment exists.
  const delay = sourceArg === "synthetic" ? 10_000 : 0;
  setTimeout(async () => {
    const watcher = values.replay
      ? await watchReplay({
          api: values.api,
          matchId,
          speed: Number(values.replay),
          onIncident,
          onMatch,
        })
      : watchLive({
          api: values.api,
          matchId,
          pollMs: Number(values.poll) * 1000,
          onIncident,
          onMatch,
        });
    stops.push(watcher.stop);
  }, delay);
}

const clipsFor = ({ w, origin }: { w: Watched; origin: string }) =>
  w.clipper.clips().map((c) => ({
    ...c,
    url: c.file ? `${origin}/clips/${w.matchId}/${c.file}` : null,
  }));

startServer({
  port,
  dataDir,
  routes: (path, origin) => {
    if (path === "/status") {
      return {
        settings,
        matches: watched.map((w) => ({
          id: w.matchId,
          title: w.title,
          phase: w.phase,
          recorder: w.recorder.status(),
          clips: w.clipper.clips().length,
        })),
      };
    }
    const clips = /^\/matches\/([^/]+)\/clips$/.exec(path);
    if (clips) {
      const w = watched.find((w) => w.matchId === clips[1]);
      return w ? clipsFor({ w, origin }) : [];
    }
    if (path === "/") {
      // A bare viewer, for checking clips without the web app.
      const rows = watched.map((w) => {
        const list = clipsFor({ w, origin })
          .map((c) =>
            c.url
              ? `<li>${c.clock} ${c.kind} (${c.team}) ${c.player ?? ""} – ready after ${c.readyAfterSecs}s<br><video src="${c.url}" controls preload="metadata" width="480"></video></li>`
              : `<li>${c.clock} ${c.kind} (${c.team}) ${c.player ?? ""} – ${c.status}${c.error ? `: ${c.error}` : ""}</li>`,
          )
          .join("");
        return `<h2>${w.title} <small>(${w.phase})</small></h2><ul>${list || "<li>No incidents yet.</li>"}</ul>`;
      });
      return `<!doctype html><title>Clipper</title><body style="font-family:system-ui">${rows.join(
        "",
      )}<p><small>rebuilt every 10s while nothing is playing</small></p><script>
// The list is built from the clipper's in-memory clips, so reload to show new ones — but
// not while a clip is playing, which would restart it.
setInterval(() => {
  const playing = [...document.querySelectorAll("video")].some((v) => !v.paused);
  if (!playing) location.reload();
}, 10000);
</script></body>`;
    }
    return undefined;
  },
});
console.log(`clipper on http://localhost:${port} (status: /status)`);

const shutdown = () => {
  for (const w of watched) for (const stop of w.stops) stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// For unattended test runs: stop (and stop ffmpeg) after this many seconds.
if (values["exit-after"]) setTimeout(shutdown, Number(values["exit-after"]) * 1000);
