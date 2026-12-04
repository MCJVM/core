import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { McjvmCore } from "../index.js";

export const SERVER_IDENTITY = {
  appName: "msvm",
  artifact: "server",
  linkName: "server.jar",
  envVar: "MS_JAR",
};

export const CLIENT_IDENTITY = {
  appName: "mcvm",
  artifact: "client",
  linkName: "client.jar",
  envVar: "MC_JAR",
};

export function sha1(buf) {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

export function makeTempDir(prefix = "mcjvm-core-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeJar(versionDir, linkName = "server.jar", contents = "fake-jar\n") {
  fs.mkdirSync(versionDir, { recursive: true });
  const jarPath = path.join(versionDir, linkName);
  fs.writeFileSync(jarPath, contents);
  return jarPath;
}

export function makeCore(overrides = {}) {
  const dir = overrides.dir || makeTempDir();
  const dataDir = overrides.dataDir || path.join(dir, "data");
  const configPath = overrides.configPath || path.join(dir, "config.json");
  const identity = overrides.identity || SERVER_IDENTITY;
  const core = new McjvmCore({
    ...identity,
    configPath,
    dataDir,
    extraLinkDir: overrides.extraLinkDir || null,
    manifestUrl: overrides.manifestUrl,
  });
  return {
    dir,
    core,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function writeManifest(core, data) {
  core.ensureDirs();
  fs.writeFileSync(core.manifestFile, JSON.stringify(data, null, 2) + "\n");
}

export const SAMPLE_MANIFEST = {
  latest: { release: "1.21.4", snapshot: "25w04a" },
  versions: [
    { id: "25w04a", type: "snapshot", url: "https://example.invalid/s.json" },
    { id: "1.21.4", type: "release", url: "https://example.invalid/r.json" },
    { id: "1.21.3", type: "release", url: "https://example.invalid/r2.json" },
  ],
};

export function startFakeMojang(extra = {}) {
  const releaseId = extra.releaseId || "1.21.4";
  const snapshotId = extra.snapshotId || "25w04a";
  const artifact = extra.artifact || "server";
  const linkName = extra.linkName || `${artifact}.jar`;
  const jar = extra.jar || Buffer.from(`minecraft-${artifact}-jar-bytes`);
  const jarSha1 = extra.jarSha1 || sha1(jar);
  const jarSize = extra.jarSize ?? jar.length;
  const routes = new Map();

  const server = http.createServer((req, res) => {
    const hit = routes.get(req.url);
    if (!hit) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(hit.status, hit.headers || {});
    res.end(hit.body);
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const origin = `http://127.0.0.1:${port}`;
      const ids = extra.ids || [snapshotId, releaseId];
      const versions = [];

      for (const id of ids) {
        const type = id === snapshotId ? "snapshot" : "release";
        const downloads = extra.missingArtifact
          ? {}
          : {
              [artifact]: {
                url: `${origin}/${id}/${linkName}`,
                sha1: jarSha1,
                ...(extra.badJarSha1 ? {} : { size: jarSize }),
              },
            };
        const body = Buffer.from(
          JSON.stringify({
            id,
            type,
            releaseTime: "2024-12-03T00:00:00+00:00",
            downloads,
          }) + "\n"
        );
        versions.push({
          id,
          type,
          url: `${origin}/${id}.json`,
          sha1: extra.badJsonSha1 ? "0".repeat(40) : sha1(body),
          releaseTime: "2024-12-03T00:00:00+00:00",
        });
        routes.set(`/${id}.json`, {
          status: 200,
          headers: { "Content-Type": "application/json" },
          body,
        });
        routes.set(
          `/${id}/${linkName}`,
          extra.missingArtifact
            ? { status: 404, body: "not found" }
            : {
                status: 200,
                body: extra.badJarSha1 ? Buffer.from("tampered-jar") : jar,
              }
        );
      }

      const manifest = Buffer.from(
        JSON.stringify({
          latest: { release: releaseId, snapshot: snapshotId },
          versions,
        })
      );
      routes.set("/manifest.json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: manifest,
      });
      routes.set("/redirect", {
        status: 302,
        headers: { Location: "/manifest.json" },
        body: "",
      });

      resolve({
        server,
        port,
        releaseId,
        snapshotId,
        jar,
        jarSha1,
        artifact,
        linkName,
        origin,
        manifestUrl: `${origin}/manifest.json`,
        close: () =>
          new Promise((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
    server.on("error", reject);
  });
}
