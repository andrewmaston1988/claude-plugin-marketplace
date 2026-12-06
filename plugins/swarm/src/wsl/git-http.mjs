import { spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SNAPSHOT_REF_PREFIX } from "./capture.mjs";

const CGI_HEADER_LIMIT = 64 * 1024;

async function* cgiBody(stdout, res) {
  let buffer = Buffer.alloc(0);
  let sent = false;
  for await (const chunk of stdout) {
    if (sent) {
      yield chunk;
      continue;
    }
    buffer = Buffer.concat([buffer, chunk]);
    const separator = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
    if ((separator?.index ?? buffer.length) > CGI_HEADER_LIMIT) throw new Error("Git sent oversized CGI headers");
    if (!separator) continue;

    const headers = {};
    let status = 200;
    for (const line of buffer.subarray(0, separator.index).toString("latin1").split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon < 1) throw new Error("Git sent a malformed CGI header");
      const name = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (name === "status") status = Number(value.split(" ", 1)[0]);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    sent = true;
    yield buffer.subarray(separator.index + separator[0].length);
  }
  if (!sent) throw new Error("Git ended the response before sending CGI headers");
}

export async function serveGit(req, res, clone, endpoint, query) {
  const env = {
    ...process.env,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_TRANSLATED: join(clone, endpoint).replaceAll("\\", "/"),
    REQUEST_METHOD: req.method,
    QUERY_STRING: query,
    REMOTE_USER: "swarm",
    REMOTE_ADDR: req.socket.remoteAddress,
  };
  delete env.GIT_PROJECT_ROOT;
  delete env.GIT_PROTOCOL;
  for (const [header, key] of [
    ["content-type", "CONTENT_TYPE"],
    ["content-length", "CONTENT_LENGTH"],
    ["content-encoding", "HTTP_CONTENT_ENCODING"],
    ["git-protocol", "HTTP_GIT_PROTOCOL"],
  ]) {
    if (req.headers[header] === undefined) delete env[key];
    else env[key] = req.headers[header];
  }

  const child = spawn("git", [
    "-c", "http.getanyfile=false",
    "-c", "receive.hideRefs=refs/",
    "-c", "receive.hideRefs=!" + SNAPSHOT_REF_PREFIX,
    "http-backend",
  ], {
    cwd: clone, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.on("error", (error) => child.stdout.destroy(error));
  res.once("close", () => {
    if (!res.writableFinished) child.kill();
  });
  req.pipe(child.stdin);

  const output = cgiBody(child.stdout, res);
  try {
    const first = await output.next();
    await pipeline(Readable.from((async function* () {
      if (!first.done) yield first.value;
      yield* output;
    })()), res);
  } finally {
    req.unpipe(child.stdin);
    req.resume();
  }
}
