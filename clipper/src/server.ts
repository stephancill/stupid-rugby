import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const types: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".json": "application/json",
};

// Serves a file from under `root`, with Range support (browsers seek <video> with ranges).
function sendFile({
  res,
  root,
  rel,
  range,
}: {
  res: ServerResponse;
  root: string;
  rel: string;
  range: string | undefined;
}) {
  const path = normalize(join(root, rel));
  if (!path.startsWith(normalize(root) + sep) || !existsSync(path)) {
    res.writeHead(404).end();
    return;
  }
  const size = statSync(path).size;
  const type = types[extname(path)] ?? "application/octet-stream";
  const match = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (match) {
    const start = match[1] ? Number(match[1]) : size - Number(match[2]);
    const end = match[1] && match[2] ? Number(match[2]) : size - 1;
    res.writeHead(206, {
      "content-type": type,
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": end - start + 1,
      "accept-ranges": "bytes",
    });
    createReadStream(path, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": size,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  createReadStream(path).pipe(res);
}

export function startServer({
  port,
  dataDir,
  routes,
}: {
  port: number;
  dataDir: string;
  // JSON routes by exact path; each returns the body or undefined for 404.
  routes: (path: string, origin: string) => unknown;
}) {
  const server = createServer((req, res) => {
    // The match page (vite dev server, another origin) reads clips from here.
    res.setHeader("access-control-allow-origin", "*");
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const files = /^\/(clips|synthetic)\/(.+)$/.exec(url.pathname);
    if (files) {
      sendFile({
        res,
        root: join(dataDir, files[1]!),
        rel: decodeURIComponent(files[2]!),
        range: req.headers.range,
      });
      return;
    }
    const body = routes(url.pathname, url.origin);
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    if (typeof body === "string") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body, null, 2));
  });
  server.listen(port);
  return server;
}
