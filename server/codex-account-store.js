"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const { resolveStateDir } = require("./studio-settings");

const REGISTRY_FILENAME = "accounts.json";
const DEFAULT_ACCOUNT_ID = "default";

function resolveUserPath(input) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith("~")) {
    return path.resolve(trimmed.replace(/^~(?=$|[\\/])/, os.homedir()));
  }
  return path.resolve(trimmed);
}

function resolveAccountsRoot(env = process.env) {
  const override = env.CLAW3D_CODEX_ACCOUNTS_DIR?.trim();
  if (override) return resolveUserPath(override);
  return path.join(resolveStateDir(env), "claw3d", "codex-accounts");
}

function sanitizeAccountId(value) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || DEFAULT_ACCOUNT_ID;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function registryPath(env = process.env) {
  return path.join(resolveAccountsRoot(env), REGISTRY_FILENAME);
}

function currentCodexHome(env = process.env) {
  return env.CLAW3D_CODEX_DEFAULT_HOME?.trim() || env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

function normalizeRegistry(raw, env = process.env) {
  const now = new Date().toISOString();
  const accounts = Array.isArray(raw?.accounts) ? raw.accounts : [];
  const normalized = accounts
    .map((account) => {
      const id = sanitizeAccountId(account?.id);
      const label = typeof account?.label === "string" && account.label.trim() ? account.label.trim() : id;
      const codexHome =
        typeof account?.codexHome === "string" && account.codexHome.trim()
          ? resolveUserPath(account.codexHome)
          : path.join(resolveAccountsRoot(env), "homes", id);
      return {
        id,
        label,
        codexHome,
        createdAt: account?.createdAt || now,
        updatedAt: account?.updatedAt || now,
      };
    })
    .filter((account, index, all) => all.findIndex((candidate) => candidate.id === account.id) === index);

  if (normalized.length === 0) {
    normalized.push({
      id: DEFAULT_ACCOUNT_ID,
      label: "Default Codex",
      codexHome: currentCodexHome(env),
      createdAt: now,
      updatedAt: now,
    });
  }

  const requestedDefault =
    typeof raw?.defaultAccountId === "string" && raw.defaultAccountId.trim()
      ? sanitizeAccountId(raw.defaultAccountId)
      : "";
  const defaultAccountId =
    requestedDefault && normalized.some((account) => account.id === requestedDefault)
      ? requestedDefault
      : normalized[0].id;

  return {
    version: 1,
    defaultAccountId,
    accounts: normalized,
  };
}

function loadRegistry(env = process.env) {
  const root = resolveAccountsRoot(env);
  ensureDir(root);
  const normalized = normalizeRegistry(readJson(registryPath(env), null), env);
  for (const account of normalized.accounts) {
    ensureDir(account.codexHome);
  }
  return normalized;
}

function saveRegistry(registry, env = process.env) {
  const root = resolveAccountsRoot(env);
  ensureDir(root);
  const normalized = normalizeRegistry(registry, env);
  fs.writeFileSync(registryPath(env), JSON.stringify(normalized, null, 2), "utf8");
  return normalized;
}

function listAccounts(env = process.env) {
  return loadRegistry(env).accounts;
}

function getDefaultAccount(env = process.env) {
  const registry = loadRegistry(env);
  return registry.accounts.find((account) => account.id === registry.defaultAccountId) || registry.accounts[0];
}

function getAccount(accountId, env = process.env) {
  const id = sanitizeAccountId(accountId);
  const registry = loadRegistry(env);
  return registry.accounts.find((account) => account.id === id) || null;
}

function upsertAccount(accountId, options = {}, env = process.env) {
  const id = sanitizeAccountId(accountId);
  const registry = loadRegistry(env);
  const now = new Date().toISOString();
  const existing = registry.accounts.find((account) => account.id === id);
  const label = typeof options.label === "string" && options.label.trim() ? options.label.trim() : existing?.label || id;
  const codexHome = options.codexHome
    ? resolveUserPath(options.codexHome)
    : existing?.codexHome || path.join(resolveAccountsRoot(env), "homes", id);
  ensureDir(codexHome);

  if (existing) {
    existing.label = label;
    existing.codexHome = codexHome;
    existing.updatedAt = now;
  } else {
    registry.accounts.push({
      id,
      label,
      codexHome,
      createdAt: now,
      updatedAt: now,
    });
  }
  if (options.makeDefault || registry.accounts.length === 1) {
    registry.defaultAccountId = id;
  }
  return saveRegistry(registry, env).accounts.find((account) => account.id === id);
}

function setDefaultAccount(accountId, env = process.env) {
  const id = sanitizeAccountId(accountId);
  const registry = loadRegistry(env);
  if (!registry.accounts.some((account) => account.id === id)) {
    throw new Error(`Codex account "${id}" does not exist.`);
  }
  registry.defaultAccountId = id;
  return saveRegistry(registry, env);
}

function removeAccount(accountId, env = process.env) {
  const id = sanitizeAccountId(accountId);
  const registry = loadRegistry(env);
  if (registry.accounts.length <= 1) {
    throw new Error("Cannot remove the only Codex account.");
  }
  registry.accounts = registry.accounts.filter((account) => account.id !== id);
  if (!registry.accounts.some((account) => account.id === registry.defaultAccountId)) {
    registry.defaultAccountId = registry.accounts[0].id;
  }
  return saveRegistry(registry, env);
}

function defaultWindowsCodexPath() {
  const candidate = path.join(os.homedir(), ".codex", ".sandbox-bin", "codex.exe");
  return fs.existsSync(candidate) ? candidate : "codex.exe";
}

function windowsPathToWslPath(input) {
  const value = String(input ?? "");
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(value);
  if (!match) return value.replace(/\\/g, "/");
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

function defaultWslCodexPath() {
  const candidate = path.join(os.homedir(), ".codex", "bin", "wsl", "codex");
  return fs.existsSync(candidate) ? windowsPathToWslPath(candidate) : "codex";
}

function resolveCodexCommand(env = process.env) {
  const configured = env.CODEX_CLI_PATH?.trim();
  const useWsl = env.CODEX_CLI_USE_WSL === "1" || (process.platform === "win32" && env.CODEX_CLI_USE_WSL !== "0");
  if (useWsl && process.platform === "win32") {
    return {
      command: "wsl.exe",
      prefixArgs: ["-e", configured ? windowsPathToWslPath(configured) : defaultWslCodexPath()],
      usesWsl: true,
    };
  }
  if (configured) {
    return { command: configured, prefixArgs: [], usesWsl: false };
  }
  if (process.platform === "win32") {
    return { command: defaultWindowsCodexPath(), prefixArgs: [], usesWsl: false };
  }
  return { command: "codex", prefixArgs: [], usesWsl: false };
}

function toCodexPath(filePath, env = process.env) {
  const invocation = resolveCodexCommand(env);
  return invocation.usesWsl ? windowsPathToWslPath(filePath) : filePath;
}

function runCodex(account, args, options = {}) {
  const invocation = resolveCodexCommand(options.env || process.env);
  const codexHome = invocation.usesWsl ? windowsPathToWslPath(account.codexHome) : account.codexHome;
  const childEnv = {
    ...process.env,
    ...(options.env || {}),
    CODEX_HOME: codexHome,
  };
  return spawn(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd: options.cwd || process.cwd(),
    env: childEnv,
    stdio: options.stdio || ["pipe", "pipe", "pipe"],
  });
}

function runCodexSync(account, args, options = {}) {
  const invocation = resolveCodexCommand(options.env || process.env);
  const codexHome = invocation.usesWsl ? windowsPathToWslPath(account.codexHome) : account.codexHome;
  return spawnSync(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd: options.cwd || process.cwd(),
    env: {
      ...process.env,
      ...(options.env || {}),
      CODEX_HOME: codexHome,
    },
    encoding: "utf8",
    input: options.input,
  });
}

function statusForAccount(account, env = process.env) {
  ensureDir(account.codexHome);
  const result = runCodexSync(account, ["login", "status"], { env });
  const stdout = String(result.stdout || "").trim();
  const stderr = String(result.stderr || "").trim();
  return {
    id: account.id,
    label: account.label,
    codexHome: account.codexHome,
    loggedIn: result.status === 0,
    statusText: stdout || stderr || (result.status === 0 ? "Logged in" : "Not logged in"),
  };
}

module.exports = {
  DEFAULT_ACCOUNT_ID,
  getAccount,
  getDefaultAccount,
  listAccounts,
  loadRegistry,
  removeAccount,
  resolveAccountsRoot,
  runCodex,
  runCodexSync,
  sanitizeAccountId,
  saveRegistry,
  setDefaultAccount,
  statusForAccount,
  toCodexPath,
  upsertAccount,
};
