# @mcjvm/core

Pure library for Minecraft version managers. It talks to Mojang’s [version manifest](https://piston-meta.mojang.com/mc/game/version_manifest_v2.json), downloads a jar (`downloads.server` or `downloads.client`), verifies SHA-1, and keeps a symlink pointed at the active version.

This package has no CLI. The unscoped tools [`msvm`](../msvm) (server) and [`mcvm`](../mcvm) (client) will wrap it.

Requires Node.js 18 or newer.

## Install

```bash
npm install @mcjvm/core
```

## Usage

```js
import { McjvmCore } from "@mcjvm/core";

const core = new McjvmCore({
  appName: "msvm",
  artifact: "server",
  linkName: "server.jar",
  envVar: "MS_JAR",
});

await core.updateManifest();
await core.install(["latest", "r"], { setActive: true });
console.log(core.getActiveVersion());
console.log(core.getActiveJarPath());
```

A client manager uses the same class with different identity:

```js
const core = new McjvmCore({
  appName: "mcvm",
  artifact: "client",
  linkName: "client.jar",
  envVar: "MC_JAR",
});
```

### Constructor options

| Option | Required | Meaning |
|---|---|---|
| `appName` | yes | Config/data directory names and `<APP>_HOME` / `<APP>_CONFIG` env keys |
| `artifact` | yes | Key under version JSON `downloads` (`server` or `client`) |
| `linkName` | yes | Filename of the jar symlink and of each installed jar |
| `envVar` | yes | Shell variable written to `env.sh` |
| `configPath` | no | Override config file path |
| `dataDir` | no | Override data directory |
| `extraLinkDir` | no | Extra directory that also gets a `<linkName>` symlink |
| `manifestUrl` | no | Override Mojang manifest URL |
| `userAgent` | no | HTTP User-Agent (default: `<appName>-node/1.0.0`) |

### Path defaults

Precedence: constructor option → `<APP>_HOME` / `<APP>_CONFIG` → config file → homedir.

- config: `$XDG_CONFIG_HOME/<appName>/config.json` or `~/.config/<appName>/config.json`
- data: `~/.<appName>`
- active jar: `~/.<appName>/<linkName>`
- versions: `~/.<appName>/versions/<id>/`

### Methods

`updateManifest`, `loadManifest`, `resolveVersionId`, `install`, `setActive`, `remove`, `getInstalledVersions`, `getActiveVersion`, `getActiveJarPath`, `getConfig`, `setConfigValue`.

Selectors: version id, `latest` / `latest r` / `latest s`, `release`, `snapshot`.

## License

Unlicense (public domain). See [UNLICENSE](UNLICENSE).
