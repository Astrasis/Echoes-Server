"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const directory = __dirname;
const build = JSON.parse(fs.readFileSync(path.join(directory, "build-info.json"), "utf8"));
const lockPath = path.join(directory, "package-lock.json");
const statePath = path.join(directory, ".echoes-dependency-state.json");
let runtime = null;
let bootstrapState = { state: "checking", message: "Checking server dependencies." };

function safeMessage(error) {
  return String(error instanceof Error ? error.message : error)
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{24,}/gi, "Bearer [redacted]")
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@").slice(0, 2_000);
}

function lockHash() {
  const normalized = fs.readFileSync(lockPath, "utf8").replace(/\r\n?/g, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function runtimePlatformSupported() {
  const [nodeMajor = Number.NaN, nodeMinor = Number.NaN] = process.versions.node
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  return ["win32", "linux", "darwin"].includes(process.platform)
    && ["x64", "arm64"].includes(process.arch)
    && (nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 9));
}

function expectedState() {
  const actualLockHash = lockHash();
  const builtLockHash = String(build.productionLockSha256 || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(builtLockHash)) {
    throw new Error("Build metadata does not contain a valid production lock hash.");
  }
  if (actualLockHash !== builtLockHash) {
    throw new Error("Production lock hash does not match the build metadata.");
  }
  return {
    lockHash: actualLockHash,
    platform: process.platform,
    arch: process.arch,
    abi: process.versions.modules,
    lanceVersion: "0.31.0",
    ipaddrVersion: "2.2.0",
  };
}

function verifyDependencies() {
  const packageJson = require(path.join(directory, "node_modules", "@lancedb", "lancedb", "package.json"));
  require(path.join(directory, "node_modules", "@lancedb", "lancedb"));
  const ipaddrPackage = require(path.join(directory, "node_modules", "ipaddr.js", "package.json"));
  require(path.join(directory, "node_modules", "ipaddr.js"));
  return {
    lanceVersion: String(packageJson.version || ""),
    ipaddrVersion: String(ipaddrPackage.version || ""),
  };
}

function persistDependencyStateBestEffort(state) {
  try {
    fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(`${statePath}.tmp`, statePath);
  } catch {
    try { fs.unlinkSync(`${statePath}.tmp`); } catch { /* ignore */ }
  }
}

function findNpmCommand() {
  const envNpm = process.env.npm_execpath;
  const validEnvNpm = envNpm && /^npm(?:-cli)?\.(?:c?js|mjs)$/i.test(path.basename(envNpm)) ? envNpm : undefined;
  const cliCandidates = [
    validEnvNpm,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "node_modules", "npm", "bin", "npm-cli.js"),
    process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules", "npm", "bin", "npm-cli.js"),
    "/usr/share/nodejs/npm/bin/npm-cli.js",
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
    "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js",
  ].filter(Boolean);
  const cli = cliCandidates.find((candidate) => fs.existsSync(candidate));
  if (cli) return { command: process.execPath, prefixArgs: [cli], shell: false };

  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const binaries = process.platform === "win32" ? ["npm.cmd", "npm.exe", "npm"] : ["npm"];
  for (const dir of pathDirs) {
    for (const binary of binaries) {
      const fullPath = path.join(dir, binary);
      if (fs.existsSync(fullPath)) {
        if (process.platform === "win32" && binary.endsWith(".cmd")) {
          const comspec = process.env.ComSpec || "cmd.exe";
          return { command: comspec, prefixArgs: ["/d", "/s", "/c", fullPath], shell: false };
        }
        return { command: fullPath, prefixArgs: [], shell: false };
      }
    }
  }
  throw new Error("npm was not found in Node.js directory or PATH; install npm alongside Node.js or install dependencies manually.");
}

function runNpmCiAsync() {
  const npm = findNpmCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(npm.command, [
      ...npm.prefixArgs,
      "ci",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ], {
      cwd: directory,
      shell: npm.shell,
      windowsHide: true,
    });
    let output = "";
    const append = (chunk) => {
      output = (output + String(chunk)).slice(-4_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error("Dependency installation timed out after 10 minutes."));
    }, 10 * 60_000);
    timer.unref?.();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status === 0) resolve();
      else reject(new Error(`Dependency installation failed (${status}): ${output.slice(-2_000) || "npm ci failed"}`));
    });
  });
}

async function installDependencies() {
  // Prefer already-working node_modules (supports npmmirror, prebuilt Docker images, and read-only mounts).
  try {
    const versions = verifyDependencies();
    const state = {
      lockHash: fs.existsSync(lockPath) ? lockHash() : String(build.productionLockSha256 || ""),
      platform: process.platform,
      arch: process.arch,
      abi: process.versions.modules,
      lanceVersion: versions.lanceVersion,
      ipaddrVersion: versions.ipaddrVersion,
    };
    persistDependencyStateBestEffort(state);
    return state;
  } catch {
    // Missing or incompatible native dependencies; validate lockfile before auto-installing.
  }

  const expected = expectedState();
  await runNpmCiAsync();
  const versions = verifyDependencies();
  const state = { ...expected, lanceVersion: versions.lanceVersion, ipaddrVersion: versions.ipaddrVersion };
  persistDependencyStateBestEffort(state);
  return state;
}

function limitedStatus(protocol) {
  return {
    build,
    protocolCompatible: protocol === undefined || (Number.isInteger(protocol) && protocol === build.apiProtocolVersion),
    platform: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      supported: runtimePlatformSupported(),
    },
    bootstrap: bootstrapState,
    subsystems: { credentials: "unavailable", jobs: "unavailable", retrieval: "unavailable" },
    pendingMigrations: [],
  };
}

async function init(router) {
  router.get("/health", (_request, response) => response.json({
    ok: bootstrapState.state !== "degraded",
    build,
    bootstrap: bootstrapState,
  }));
  try {
    const dependency = await installDependencies();
    bootstrapState = { state: "ready", dependencyHash: dependency.lockHash };
    process.env.ECHOES_BOOTSTRAP_STATE = "ready";
    process.env.ECHOES_DEPENDENCY_HASH = dependency.lockHash;
    delete process.env.ECHOES_BOOTSTRAP_MESSAGE;
  } catch (error) {
    bootstrapState = { state: "degraded", message: safeMessage(error) };
    process.env.ECHOES_BOOTSTRAP_STATE = "degraded";
    process.env.ECHOES_BOOTSTRAP_MESSAGE = bootstrapState.message;
    console.error("[Echoes] Dependency bootstrap degraded (non-retrieval features remain available):", bootstrapState.message);
  }

  try {
    runtime = require(path.join(directory, "runtime.cjs"));
    await runtime.init(router);
  } catch (runtimeError) {
    if (bootstrapState.state !== "degraded") {
      bootstrapState = { state: "degraded", message: safeMessage(runtimeError) };
      process.env.ECHOES_BOOTSTRAP_STATE = "degraded";
      process.env.ECHOES_BOOTSTRAP_MESSAGE = bootstrapState.message;
    }
    router.get("/system/status", (request, response) => {
      const rawProtocol = request.headers?.["x-echoes-api-protocol"];
      response.json(limitedStatus(rawProtocol === undefined ? undefined : Number(rawProtocol)));
    });
    router.post("/system/diagnostics", (request, response) => {
      const now = new Date().toISOString();
      const status = limitedStatus(request.body?.clientProtocol);
      const checks = [{
        id: "bootstrap_dependency",
        title: "Server dependencies",
        state: "fail",
        message: bootstrapState.message,
      }];
      response.status(202).json({
        job: {
          id: `bootstrap_diagnostic_${Date.now()}`,
          type: "system-diagnostics",
          status: "succeeded",
          progress: 1,
          message: "Limited diagnostics completed",
          createdAt: now,
          updatedAt: now,
          result: {
            status,
            checks,
            bundle: {
              build,
              platform: status.platform,
              bootstrap: status.bootstrap,
              subsystems: status.subsystems,
              checks,
              generatedAt: now,
            },
          },
        },
      });
    });
    console.error("[Echoes] Limited maintenance mode:", bootstrapState.message);
  }
}

async function exit() {
  if (runtime?.exit) await runtime.exit();
}

module.exports = {
  init,
  exit,
  info: {
    id: "echoes-memory",
    name: "Echoes Memory System",
    description: "Structured and semantic long-term memory for SillyTavern.",
  },
};
