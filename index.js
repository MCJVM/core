import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const DEFAULT_USER_AGENT = "mcjvm-core/1.0.0";

function envPrefix(appName) {
  return String(appName).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function getDefaultConfigPath(appName) {
  if (!appName) {
    throw new Error("getDefaultConfigPath requires appName");
  }
  const envKey = `${envPrefix(appName)}_CONFIG`;
  if (process.env[envKey]) {
    return path.resolve(process.env[envKey]);
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME
    ? path.resolve(process.env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), ".config");
  return path.join(xdgConfig, appName, "config.json");
}

function getDefaultDataDir(appName) {
  if (!appName) {
    throw new Error("getDefaultDataDir requires appName");
  }
  return path.join(os.homedir(), `.${appName}`);
}

function readConfigFile(configPath) {
  if (!configPath || !fs.existsSync(configPath)) {
    return {};
  }
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function httpModuleFor(url) {
  const protocol = new URL(url).protocol;
  if (protocol === "http:") return http;
  if (protocol === "https:") return https;
  throw new Error(`Unsupported protocol ${protocol} for ${url}`);
}

function fetchBuffer(url, options = {}) {
  const redirectsLeft = options.redirectsLeft ?? 5;
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;

  return new Promise((resolve, reject) => {
    const req = httpModuleFor(url).get(
      url,
      {
        headers: {
          "User-Agent": userAgent,
        },
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects while fetching ${url}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(
            fetchBuffer(nextUrl, { ...options, redirectsLeft: redirectsLeft - 1 })
          );
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} while fetching ${url}`));
          return;
        }

        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      }
    );

    req.setTimeout(60000, () => {
      req.destroy(new Error(`Request timed out for ${url}`));
    });
    req.on("error", reject);
  });
}

async function fetchJson(url, options = {}) {
  const buf = await fetchBuffer(url, options);
  return JSON.parse(buf.toString("utf8"));
}

function sha1Buffer(buf) {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

function sha1File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha1");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function replaceSymlink(targetPath, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite non-symlink file at ${linkPath}`);
    }
    fs.unlinkSync(linkPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  fs.symlinkSync(targetPath, linkPath);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

class McjvmCore {
  constructor(options = {}) {
    if (!options.appName) {
      throw new Error("McjvmCore requires options.appName");
    }
    if (!options.artifact) {
      throw new Error("McjvmCore requires options.artifact");
    }
    if (!options.linkName) {
      throw new Error("McjvmCore requires options.linkName");
    }
    if (!options.envVar) {
      throw new Error("McjvmCore requires options.envVar");
    }

    this.appName = options.appName;
    this.artifact = options.artifact;
    this.linkName = options.linkName;
    this.envVar = options.envVar;
    this.userAgent = options.userAgent || `${this.appName}-node/1.0.0`;

    this.configPath = path.resolve(
      options.configPath || getDefaultConfigPath(this.appName)
    );
    const fileCfg = readConfigFile(this.configPath);
    const homeEnv = process.env[`${envPrefix(this.appName)}_HOME`];

    const rawDataDir =
      options.dataDir || homeEnv || fileCfg.dataDir || getDefaultDataDir(this.appName);

    this.dataDir = path.resolve(rawDataDir);
    this.extraLinkDir =
      options.extraLinkDir ||
      fileCfg.extraLinkDir ||
      fileCfg.serverDir ||
      fileCfg.clientDir ||
      null;
    this.manifestUrl = options.manifestUrl || fileCfg.manifestUrl || MANIFEST_URL;

    this.versionsDir = path.join(this.dataDir, "versions");
    this.jarLink = path.join(this.dataDir, this.linkName);
    this.envFile = path.join(this.dataDir, "env.sh");
    this.manifestFile = path.join(this.versionsDir, "version_manifest_v2.json");
    this.managerFile = path.join(this.versionsDir, "version_manager.json");
  }

  jarPathFor(versionId) {
    return path.join(this.versionsDir, versionId, this.linkName);
  }

  fetchOptions() {
    return { userAgent: this.userAgent };
  }

  getConfig() {
    return readConfigFile(this.configPath);
  }

  setConfigValue(key, value) {
    const currentCfg = this.getConfig();
    currentCfg[key] = value;
    writeJsonAtomic(this.configPath, currentCfg);
    return currentCfg;
  }

  ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.versionsDir, { recursive: true });
  }

  emptyManagerState() {
    return {
      defaultVersion: null,
      linkPath: this.jarLink,
      activeJar: null,
      versions: {},
      updatedAt: null,
    };
  }

  getManagerState() {
    if (!fs.existsSync(this.managerFile)) {
      return this.emptyManagerState();
    }
    const raw = fs.readFileSync(this.managerFile, "utf8").trim();
    if (!raw) {
      return this.emptyManagerState();
    }
    const parsed = JSON.parse(raw);
    return {
      defaultVersion: parsed.defaultVersion || null,
      linkPath: parsed.linkPath || parsed.serverLink || this.jarLink,
      activeJar: parsed.activeJar || null,
      versions:
        parsed.versions && typeof parsed.versions === "object" ? parsed.versions : {},
      updatedAt: parsed.updatedAt || null,
    };
  }

  saveManagerState(state) {
    this.ensureDirs();
    const nextState = {
      ...state,
      linkPath: this.jarLink,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.managerFile, nextState);
    return nextState;
  }

  writeEnvFile(activeJarLink) {
    this.ensureDirs();
    const content = activeJarLink
      ? `export ${this.envVar}=${JSON.stringify(activeJarLink)}\n`
      : `unset ${this.envVar}\n`;
    const tmpPath = `${this.envFile}.tmp`;
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, this.envFile);
  }

  async updateManifest() {
    this.ensureDirs();
    const data = await fetchJson(this.manifestUrl, this.fetchOptions());
    writeJsonAtomic(this.manifestFile, data);
    return data;
  }

  async loadManifest(autoUpdate = true) {
    if (!fs.existsSync(this.manifestFile)) {
      if (autoUpdate) {
        return this.updateManifest();
      }
      throw new Error(
        `Manifest not found at ${this.manifestFile}. Run '${this.appName} update' first.`
      );
    }
    return JSON.parse(fs.readFileSync(this.manifestFile, "utf8"));
  }

  resolveVersionId(manifest, selectorTokens, { installedOnly = false } = {}) {
    if (!Array.isArray(selectorTokens) || selectorTokens.length === 0) {
      return null;
    }

    const tokens = selectorTokens.map((t) => String(t).toLowerCase());
    const latest = manifest.latest || {};
    const versions = Array.isArray(manifest.versions) ? manifest.versions : [];

    if (selectorTokens.length === 1) {
      const rawId = selectorTokens[0];
      if (installedOnly && fs.existsSync(this.jarPathFor(rawId))) {
        return rawId;
      }
      const exact = versions.find((v) => v.id === rawId);
      if (exact) {
        return exact.id;
      }
    }

    if (tokens[0] === "latest") {
      const kind = tokens[1] || "release";
      let verId = null;
      if (kind === "r" || kind === "release") {
        verId = latest.release || null;
      } else if (kind === "s" || kind === "snapshot") {
        verId = latest.snapshot || null;
      } else {
        throw new Error(
          `Unknown latest target '${kind}'. Use 'r'/'release' or 's'/'snapshot'.`
        );
      }

      if (installedOnly && verId && !fs.existsSync(this.jarPathFor(verId))) {
        return null;
      }
      return verId;
    }

    const typeMap = {
      r: "release",
      release: "release",
      s: "snapshot",
      snapshot: "snapshot",
    };
    if (tokens.length === 1 && typeMap[tokens[0]]) {
      const targetType = typeMap[tokens[0]];
      for (const v of versions) {
        if (v.type === targetType && v.id) {
          if (!installedOnly || fs.existsSync(this.jarPathFor(v.id))) {
            return v.id;
          }
        }
      }
    }

    return null;
  }

  getInstalledVersions() {
    if (!fs.existsSync(this.versionsDir)) {
      return [];
    }
    return fs
      .readdirSync(this.versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(this.jarPathFor(d.name)))
      .map((d) => d.name)
      .sort();
  }

  getActiveVersion() {
    const resolved = this.getActiveJarPath();
    if (!resolved) {
      return null;
    }
    return path.basename(path.dirname(resolved));
  }

  getActiveJarPath() {
    if (!fs.existsSync(this.jarLink)) {
      return null;
    }
    try {
      return fs.realpathSync(this.jarLink);
    } catch {
      return null;
    }
  }

  async install(selectorTokens, { force = false, setActive = false } = {}) {
    const manifest = await this.loadManifest(true);
    const verId = this.resolveVersionId(manifest, selectorTokens, {
      installedOnly: false,
    });
    if (!verId) {
      throw new Error(
        `Could not resolve version from selector: ${selectorTokens.join(" ")}`
      );
    }

    const entry = (manifest.versions || []).find((v) => v.id === verId);
    if (!entry || !entry.url) {
      throw new Error(`Version '${verId}' metadata URL not found in manifest.`);
    }

    const versionDir = path.join(this.versionsDir, verId);
    const jarPath = this.jarPathFor(verId);
    const metaPath = path.join(versionDir, `${verId}.json`);
    const shaPath = path.join(versionDir, "sha1.txt");

    fs.mkdirSync(versionDir, { recursive: true });

    let verMeta = null;
    let jsonSha1 = entry.sha1 || null;
    if (!force && fs.existsSync(metaPath)) {
      const existingJsonSha1 = await sha1File(metaPath);
      if (!entry.sha1 || existingJsonSha1.toLowerCase() === entry.sha1.toLowerCase()) {
        verMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        jsonSha1 = existingJsonSha1;
      }
    }

    if (!verMeta) {
      const jsonBuf = await fetchBuffer(entry.url, this.fetchOptions());
      const actualJsonSha1 = sha1Buffer(jsonBuf);
      if (entry.sha1 && actualJsonSha1.toLowerCase() !== entry.sha1.toLowerCase()) {
        throw new Error(
          `SHA-1 mismatch for ${verId}.json: expected ${entry.sha1}, got ${actualJsonSha1}`
        );
      }
      verMeta = JSON.parse(jsonBuf.toString("utf8"));
      jsonSha1 = actualJsonSha1;
      const tmpMetaPath = `${metaPath}.tmp`;
      fs.writeFileSync(tmpMetaPath, JSON.stringify(verMeta, null, 2) + "\n", "utf8");
      fs.renameSync(tmpMetaPath, metaPath);
    }

    const artifactDl = verMeta && verMeta.downloads && verMeta.downloads[this.artifact];
    if (!artifactDl || !artifactDl.url) {
      throw new Error(
        `Version ${verId} does not provide a ${this.artifact} download.`
      );
    }

    const recordInstalled = (sha1, size) => {
      const state = this.getManagerState();
      state.versions[verId] = {
        id: verId,
        type: entry.type || verMeta.type || null,
        releaseTime: entry.releaseTime || verMeta.releaseTime || null,
        jsonPath: metaPath,
        jsonSha1,
        jarPath,
        sha1,
        size,
        installedAt: new Date().toISOString(),
      };
      this.saveManagerState(state);
    };

    if (!force && fs.existsSync(jarPath)) {
      const expectedSha1 =
        artifactDl.sha1 ||
        (fs.existsSync(shaPath)
          ? fs.readFileSync(shaPath, "utf8").trim().split(/\s+/)[0]
          : null);
      if (expectedSha1) {
        const actualSha1 = await sha1File(jarPath);
        if (actualSha1.toLowerCase() === expectedSha1.toLowerCase()) {
          const stat = fs.statSync(jarPath);
          fs.writeFileSync(shaPath, `${actualSha1}  ${this.linkName}\n`, "utf8");
          recordInstalled(actualSha1, stat.size);
          if (setActive) {
            await this.setActive([verId]);
          }
          return {
            versionId: verId,
            jarPath,
            metaPath,
            sha1: actualSha1,
            alreadyInstalled: true,
          };
        }
      }
    }

    const partPath = `${jarPath}.part`;
    try {
      const buf = await fetchBuffer(artifactDl.url, this.fetchOptions());

      if (typeof artifactDl.size === "number" && buf.length !== artifactDl.size) {
        throw new Error(
          `Size mismatch for ${verId}: expected ${artifactDl.size}, got ${buf.length}`
        );
      }

      const actualSha1 = sha1Buffer(buf);
      if (artifactDl.sha1 && actualSha1.toLowerCase() !== artifactDl.sha1.toLowerCase()) {
        throw new Error(
          `SHA-1 mismatch for ${verId}: expected ${artifactDl.sha1}, got ${actualSha1}`
        );
      }

      fs.writeFileSync(partPath, buf);
      fs.renameSync(partPath, jarPath);
      fs.writeFileSync(shaPath, `${actualSha1}  ${this.linkName}\n`, "utf8");
      recordInstalled(actualSha1, buf.length);

      if (setActive) {
        await this.setActive([verId]);
      }

      return {
        versionId: verId,
        jarPath,
        metaPath,
        sha1: actualSha1,
        alreadyInstalled: false,
      };
    } finally {
      try {
        fs.unlinkSync(partPath);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
    }
  }

  async setActive(selectorTokens) {
    let verId = null;
    if (fs.existsSync(this.manifestFile)) {
      const manifest = await this.loadManifest(false);
      verId = this.resolveVersionId(manifest, selectorTokens, { installedOnly: true });
    }

    if (!verId && selectorTokens.length === 1) {
      const candidate = selectorTokens[0];
      if (fs.existsSync(this.jarPathFor(candidate))) {
        verId = candidate;
      }
    }

    if (!verId) {
      throw new Error(
        `Installed version not found for '${selectorTokens.join(" ")}'.`
      );
    }

    const targetJar = fs.realpathSync(this.jarPathFor(verId));
    replaceSymlink(targetJar, this.jarLink);

    let extraLinkPath = null;
    if (this.extraLinkDir) {
      extraLinkPath = path.join(path.resolve(this.extraLinkDir), this.linkName);
      replaceSymlink(targetJar, extraLinkPath);
    }

    const state = this.getManagerState();
    state.defaultVersion = verId;
    state.activeJar = targetJar;
    if (!state.versions[verId]) {
      const metaPath = path.join(this.versionsDir, verId, `${verId}.json`);
      const stat = fs.statSync(targetJar);
      state.versions[verId] = {
        id: verId,
        type: null,
        releaseTime: null,
        jsonPath: fs.existsSync(metaPath) ? metaPath : null,
        jsonSha1: null,
        jarPath: targetJar,
        sha1: await sha1File(targetJar),
        size: stat.size,
        installedAt: new Date().toISOString(),
      };
    }
    this.saveManagerState(state);
    this.writeEnvFile(this.jarLink);

    return {
      versionId: verId,
      linkPath: this.jarLink,
      extraLinkPath,
      targetJar,
      envFile: this.envFile,
    };
  }

  async remove(selectorTokens) {
    let verId = null;
    if (fs.existsSync(this.manifestFile)) {
      const manifest = await this.loadManifest(false);
      verId = this.resolveVersionId(manifest, selectorTokens, { installedOnly: false });
    }
    if (!verId && selectorTokens.length === 1) {
      verId = selectorTokens[0];
    }

    if (!verId) {
      throw new Error(
        `Could not resolve version from selector: ${selectorTokens.join(" ")}`
      );
    }

    const versionDir = path.join(this.versionsDir, verId);
    if (!fs.existsSync(versionDir)) {
      throw new Error(`Version ${verId} is not installed.`);
    }

    const wasActive = this.getActiveVersion() === verId;
    if (wasActive) {
      try {
        fs.unlinkSync(this.jarLink);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }

      if (this.extraLinkDir) {
        const extraLinkPath = path.join(
          path.resolve(this.extraLinkDir),
          this.linkName
        );
        try {
          const stat = fs.lstatSync(extraLinkPath);
          if (stat.isSymbolicLink()) {
            const target = fs.readlinkSync(extraLinkPath);
            const resolvedTarget = path.resolve(path.dirname(extraLinkPath), target);
            if (resolvedTarget.startsWith(path.resolve(versionDir) + path.sep)) {
              fs.unlinkSync(extraLinkPath);
            }
          }
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }

      this.writeEnvFile(null);
    }

    fs.rmSync(versionDir, { recursive: true, force: true });

    const state = this.getManagerState();
    delete state.versions[verId];
    if (state.defaultVersion === verId || wasActive) {
      state.defaultVersion = null;
      state.activeJar = null;
    }
    this.saveManagerState(state);

    return { versionId: verId, removedDir: versionDir };
  }
}

export {
  MANIFEST_URL,
  McjvmCore,
  fetchBuffer,
  fetchJson,
  getDefaultConfigPath,
  getDefaultDataDir,
  sha1Buffer,
  sha1File,
};
