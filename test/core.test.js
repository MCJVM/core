import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  McjvmCore,
  fetchBuffer,
  fetchJson,
  getDefaultConfigPath,
  getDefaultDataDir,
  sha1Buffer,
  sha1File,
} from "../index.js";
import {
  CLIENT_IDENTITY,
  SAMPLE_MANIFEST,
  SERVER_IDENTITY,
  makeCore,
  makeTempDir,
  sha1,
  startFakeMojang,
  writeJar,
  writeManifest,
} from "./helpers.js";

describe("path defaults", () => {
  it("resolves config and data directories from env and home", () => {
    const saved = {
      MSVM_CONFIG: process.env.MSVM_CONFIG,
      MCVM_CONFIG: process.env.MCVM_CONFIG,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };

    try {
      delete process.env.MSVM_CONFIG;
      process.env.XDG_CONFIG_HOME = "/tmp/xdg-config";
      assert.equal(
        getDefaultConfigPath("msvm"),
        path.join("/tmp/xdg-config", "msvm", "config.json")
      );

      process.env.MSVM_CONFIG = "/tmp/custom-msvm.json";
      assert.equal(getDefaultConfigPath("msvm"), path.resolve("/tmp/custom-msvm.json"));

      delete process.env.MSVM_CONFIG;
      delete process.env.XDG_CONFIG_HOME;
      assert.equal(
        getDefaultConfigPath("msvm"),
        path.join(os.homedir(), ".config", "msvm", "config.json")
      );
      assert.equal(
        getDefaultConfigPath("mcvm"),
        path.join(os.homedir(), ".config", "mcvm", "config.json")
      );

      assert.equal(getDefaultDataDir("msvm"), path.join(os.homedir(), ".msvm"));
      assert.equal(getDefaultDataDir("mcvm"), path.join(os.homedir(), ".mcvm"));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("requires appName", () => {
    assert.throws(() => getDefaultConfigPath(), /appName/);
    assert.throws(() => getDefaultDataDir(), /appName/);
    assert.throws(() => new McjvmCore({}), /appName/);
  });
});

describe("sha1 helpers", () => {
  it("hashes a buffer and a file the same way", async () => {
    const buf = Buffer.from("hello");
    assert.equal(sha1Buffer(buf), sha1(buf));

    const dir = makeTempDir();
    try {
      const filePath = path.join(dir, "a.bin");
      fs.writeFileSync(filePath, "hello");
      assert.equal(await sha1File(filePath), sha1(buf));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("McjvmCore config", () => {
  it("reads dataDir and extraLinkDir from the config file", () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "config.json");
      const dataDir = path.join(dir, "data");
      const extraLinkDir = path.join(dir, "server");
      fs.writeFileSync(configPath, JSON.stringify({ dataDir, extraLinkDir }));
      const core = new McjvmCore({ ...SERVER_IDENTITY, configPath });
      assert.equal(core.dataDir, path.resolve(dataDir));
      assert.equal(core.extraLinkDir, extraLinkDir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers constructor dataDir over the config file", () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({ dataDir: path.join(dir, "from-file") })
      );
      const { core, cleanup } = makeCore({
        configPath,
        dataDir: path.join(dir, "from-ctor"),
      });
      try {
        assert.equal(core.dataDir, path.resolve(path.join(dir, "from-ctor")));
      } finally {
        cleanup();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers <APP>_HOME over the config file", () => {
    const dir = makeTempDir();
    const saved = process.env.MSVM_HOME;
    try {
      const configPath = path.join(dir, "config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({ dataDir: path.join(dir, "from-file") })
      );
      process.env.MSVM_HOME = path.join(dir, "from-env");
      const core = new McjvmCore({ ...SERVER_IDENTITY, configPath });
      assert.equal(core.dataDir, path.resolve(path.join(dir, "from-env")));
    } finally {
      if (saved === undefined) delete process.env.MSVM_HOME;
      else process.env.MSVM_HOME = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("setConfigValue writes JSON atomically", () => {
    const { core, dir, cleanup } = makeCore();
    try {
      core.setConfigValue("extraLinkDir", "/opt/minecraft");
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
      assert.equal(saved.extraLinkDir, "/opt/minecraft");
    } finally {
      cleanup();
    }
  });
});

describe("version resolution and local state", () => {
  it("resolves ids, latest aliases, and type filters", async () => {
    const { core, cleanup } = makeCore();
    try {
      writeManifest(core, SAMPLE_MANIFEST);
      const manifest = await core.loadManifest(false);
      assert.equal(core.resolveVersionId(manifest, ["1.21.4"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["latest"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["latest", "r"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["latest", "release"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["latest", "s"]), "25w04a");
      assert.equal(core.resolveVersionId(manifest, ["latest", "snapshot"]), "25w04a");
      assert.equal(core.resolveVersionId(manifest, ["release"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["r"]), "1.21.4");
      assert.equal(core.resolveVersionId(manifest, ["snapshot"]), "25w04a");
      assert.equal(core.resolveVersionId(manifest, []), null);
      assert.equal(core.resolveVersionId(manifest, ["nope"]), null);
      assert.throws(
        () => core.resolveVersionId(manifest, ["latest", "beta"]),
        /Unknown latest target/
      );
    } finally {
      cleanup();
    }
  });

  it("tracks manager state and installed versions", () => {
    const { core, cleanup } = makeCore();
    try {
      writeJar(path.join(core.versionsDir, "1.21.4"), core.linkName);
      writeJar(path.join(core.versionsDir, "25w04a"), core.linkName);
      assert.deepEqual(core.getInstalledVersions(), ["1.21.4", "25w04a"]);

      const state = core.saveManagerState({
        defaultVersion: "1.21.4",
        activeJar: core.jarPathFor("1.21.4"),
        versions: { "1.21.4": { id: "1.21.4", type: "release" } },
      });
      assert.equal(state.linkPath, core.jarLink);
      assert.ok(state.updatedAt);
      assert.equal(core.getManagerState().defaultVersion, "1.21.4");
    } finally {
      cleanup();
    }
  });

  it("setActive creates the jar symlink and env file", async () => {
    const { core, cleanup } = makeCore();
    try {
      writeJar(path.join(core.versionsDir, "1.21.4"), core.linkName);
      const res = await core.setActive(["1.21.4"]);
      assert.equal(res.versionId, "1.21.4");
      assert.equal(core.getActiveVersion(), "1.21.4");
      assert.equal(
        fs.realpathSync(core.jarLink),
        fs.realpathSync(core.jarPathFor("1.21.4"))
      );
      assert.match(fs.readFileSync(core.envFile, "utf8"), /^export MS_JAR=/);
    } finally {
      cleanup();
    }
  });

  it("refuses to overwrite a non-symlink jar", async () => {
    const dir = makeTempDir();
    try {
      const dataDir = path.join(dir, "data");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, "server.jar"), "not-a-link");
      writeJar(path.join(dataDir, "versions", "1.21.4"), "server.jar");
      const { core, cleanup } = makeCore({
        dataDir,
        configPath: path.join(dir, "config.json"),
      });
      try {
        await assert.rejects(
          core.setActive(["1.21.4"]),
          /Refusing to overwrite non-symlink/
        );
      } finally {
        cleanup();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("also links into extraLinkDir when configured", async () => {
    const dir = makeTempDir();
    try {
      const dataDir = path.join(dir, "data");
      const extraLinkDir = path.join(dir, "server");
      writeJar(path.join(dataDir, "versions", "1.21.4"), "server.jar");
      const { core, cleanup } = makeCore({
        dataDir,
        extraLinkDir,
        configPath: path.join(dir, "config.json"),
      });
      try {
        const res = await core.setActive(["1.21.4"]);
        assert.ok(res.extraLinkPath);
        assert.equal(
          fs.realpathSync(res.extraLinkPath),
          fs.realpathSync(path.join(dataDir, "versions", "1.21.4", "server.jar"))
        );
      } finally {
        cleanup();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("remove deletes the version and clears the active link", async () => {
    const { core, cleanup } = makeCore();
    try {
      writeJar(path.join(core.versionsDir, "1.21.4"), core.linkName);
      writeJar(path.join(core.versionsDir, "25w04a"), core.linkName);
      await core.setActive(["1.21.4"]);

      const res = await core.remove(["25w04a"]);
      assert.equal(res.versionId, "25w04a");
      assert.equal(fs.existsSync(path.join(core.versionsDir, "25w04a")), false);
      assert.equal(core.getActiveVersion(), "1.21.4");

      await core.remove(["1.21.4"]);
      assert.equal(core.getActiveVersion(), null);
      assert.equal(fs.existsSync(core.jarLink), false);
      assert.equal(fs.readFileSync(core.envFile, "utf8"), "unset MS_JAR\n");
    } finally {
      cleanup();
    }
  });
});

describe("fetch and install against a local Mojang stub", () => {
  let stub;

  before(async () => {
    stub = await startFakeMojang();
  });

  after(async () => {
    await stub.close();
  });

  it("follows redirects when fetching", async () => {
    const buf = await fetchBuffer(`${stub.origin}/redirect`);
    const json = JSON.parse(buf.toString("utf8"));
    assert.equal(json.latest.release, stub.releaseId);
  });

  it("updateManifest writes version_manifest_v2.json", async () => {
    const { core, cleanup } = makeCore({ manifestUrl: stub.manifestUrl });
    try {
      const data = await core.updateManifest();
      assert.equal(data.latest.release, stub.releaseId);
      assert.equal(fs.existsSync(core.manifestFile), true);
      const onDisk = await fetchJson(stub.manifestUrl);
      assert.equal(onDisk.latest.snapshot, stub.snapshotId);
    } finally {
      cleanup();
    }
  });

  it("install downloads, verifies SHA-1, and records state", async () => {
    const { core, cleanup } = makeCore({ manifestUrl: stub.manifestUrl });
    try {
      const res = await core.install(["latest", "r"]);
      assert.equal(res.versionId, stub.releaseId);
      assert.equal(res.alreadyInstalled, false);
      assert.equal(res.sha1, stub.jarSha1);
      assert.equal(fs.existsSync(res.jarPath), true);
      assert.equal(core.getManagerState().versions[stub.releaseId].sha1, stub.jarSha1);

      const again = await core.install([stub.releaseId]);
      assert.equal(again.alreadyInstalled, true);
    } finally {
      cleanup();
    }
  });

  it("install setActive points the symlink at the new jar", async () => {
    const { core, cleanup } = makeCore({ manifestUrl: stub.manifestUrl });
    try {
      const res = await core.install(["latest", "s"], { setActive: true });
      assert.equal(res.versionId, stub.snapshotId);
      assert.equal(core.getActiveVersion(), stub.snapshotId);
    } finally {
      cleanup();
    }
  });

  it("rejects a SHA-1 mismatch on the version JSON", async () => {
    const bad = await startFakeMojang({
      badJsonSha1: true,
      releaseId: "bad-json",
      ids: ["bad-json"],
    });
    const { core, cleanup } = makeCore({ manifestUrl: bad.manifestUrl });
    try {
      await assert.rejects(core.install(["bad-json"]), /SHA-1 mismatch/);
    } finally {
      cleanup();
      await bad.close();
    }
  });

  it("rejects a SHA-1 mismatch on the jar", async () => {
    const bad = await startFakeMojang({
      badJarSha1: true,
      releaseId: "bad-jar",
      ids: ["bad-jar"],
    });
    const { core, cleanup } = makeCore({ manifestUrl: bad.manifestUrl });
    try {
      await assert.rejects(core.install(["bad-jar"]), /SHA-1 mismatch/);
    } finally {
      cleanup();
      await bad.close();
    }
  });

  it("installs a client artifact as client.jar", async () => {
    const clientStub = await startFakeMojang({
      artifact: "client",
      linkName: "client.jar",
    });
    const { core, cleanup } = makeCore({
      identity: CLIENT_IDENTITY,
      manifestUrl: clientStub.manifestUrl,
    });
    try {
      const res = await core.install(["latest", "r"], { setActive: true });
      assert.equal(res.versionId, clientStub.releaseId);
      assert.equal(path.basename(res.jarPath), "client.jar");
      assert.equal(core.getActiveVersion(), clientStub.releaseId);
      assert.match(fs.readFileSync(core.envFile, "utf8"), /^export MC_JAR=/);
    } finally {
      cleanup();
      await clientStub.close();
    }
  });
});
