"use strict";

const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const {
  getAccount,
  getDefaultAccount,
  listAccounts,
  loadRegistry,
  runCodex,
  sanitizeAccountId,
  statusForAccount,
  toCodexPath,
} = require("./codex-account-store");

const ADAPTER_PORT = parseInt(process.env.CODEX_ADAPTER_PORT || "17770", 10);
const DEFAULT_MODEL = process.env.CODEX_ADAPTER_MODEL || "codex/default";
const DEFAULT_WORKDIR = process.env.CODEX_ADAPTER_WORKDIR || process.cwd();
const EXEC_TIMEOUT_MS = parseInt(process.env.CODEX_ADAPTER_TIMEOUT_MS || `${10 * 60 * 1000}`, 10);
const EXEC_SANDBOX = process.env.CODEX_ADAPTER_SANDBOX || "read-only";

function jsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        req.destroy(new Error("Request body is too large."));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function normalizeModelList() {
  const configured = (process.env.CODEX_ADAPTER_MODELS || DEFAULT_MODEL)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const unique = [...new Set(configured)];
  return unique.length > 0 ? unique : [DEFAULT_MODEL];
}

function accountStatuses() {
  const registry = loadRegistry();
  return {
    defaultAccountId: registry.defaultAccountId,
    accounts: registry.accounts.map((account) => statusForAccount(account)),
  };
}

function statusSummary() {
  const statuses = accountStatuses();
  const loggedInCount = statuses.accounts.filter((account) => account.loggedIn).length;
  return {
    ...statuses,
    loggedInCount,
    totalCount: statuses.accounts.length,
    runtimeStatus: loggedInCount > 0 ? "ok" : "login_required",
  };
}

function roleMapFromAccounts(statuses) {
  const active = {};
  for (const account of statuses.accounts) {
    active[account.id] = account.loggedIn ? "logged-in" : "login-required";
  }
  return active;
}

function handleHealth(_req, res) {
  const summary = statusSummary();
  jsonResponse(res, 200, {
    ok: true,
    status: summary.runtimeStatus,
    runtime: {
      name: "Codex CLI Adapter",
      vendor: "OpenAI",
      version: null,
      active_model: DEFAULT_MODEL,
    },
    accounts: {
      total: summary.totalCount,
      loggedIn: summary.loggedInCount,
      defaultAccountId: summary.defaultAccountId,
    },
  });
}

function handleState(_req, res) {
  const summary = statusSummary();
  const defaultAccount = summary.accounts.find((account) => account.id === summary.defaultAccountId);
  jsonResponse(res, 200, {
    profileName: "codex-cli",
    profile: "codex-cli",
    registry_profile: "codex-cli",
    active: roleMapFromAccounts(summary),
    identity: {
      name: defaultAccount?.label || "Codex",
      role: summary.defaultAccountId,
      lane: summary.defaultAccountId,
      model_id: DEFAULT_MODEL,
    },
    runtime: {
      name: "Codex CLI Adapter",
      vendor: "OpenAI",
      status: summary.runtimeStatus,
      active_model: DEFAULT_MODEL,
      governance: EXEC_SANDBOX,
    },
    accounts: summary.accounts.map((account) => ({
      id: account.id,
      label: account.label,
      loggedIn: account.loggedIn,
      statusText: account.statusText,
    })),
  });
}

function handleRegistry(_req, res) {
  const models = {};
  for (const model of normalizeModelList()) {
    models[model] = {
      id: model,
      name: model === "codex/default" ? "Codex default" : model,
      provider: "codex-cli",
    };
  }
  const summary = statusSummary();
  jsonResponse(res, 200, {
    models,
    accounts: summary.accounts.map((account) => ({
      id: account.id,
      label: account.label,
      loggedIn: account.loggedIn,
    })),
    defaultAccountId: summary.defaultAccountId,
  });
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof item.text === "string") return item.text;
        return "";
      })
      .join("");
  }
  return "";
}

function buildPrompt(payload, account) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const transcript = messages
    .map((message) => {
      const role = typeof message?.role === "string" ? message.role : "user";
      const text = contentToText(message?.content).trim();
      if (!text) return "";
      return `${role.toUpperCase()}:\n${text}`;
    })
    .filter(Boolean)
    .join("\n\n");

  const lane = typeof payload.lane === "string" && payload.lane.trim() ? payload.lane.trim() : account.id;
  const role = typeof payload.role === "string" && payload.role.trim() ? payload.role.trim() : lane;

  return [
    `You are running as the Claw3D Codex CLI adapter account "${account.label}" (${account.id}).`,
    `Runtime lane: ${lane}. Runtime role: ${role}.`,
    "Answer the latest user message directly. Keep file edits local to the configured workspace when the sandbox allows edits.",
    transcript || "USER:\nHello.",
  ].join("\n\n");
}

function resolveAccountForPayload(payload) {
  const requested =
    sanitizeAccountId(payload.account_id || payload.accountId || payload.lane || payload.role || "");
  return (requested && getAccount(requested)) || getDefaultAccount();
}

function shouldPassModel(model) {
  return typeof model === "string" && model.trim() && model.trim() !== "codex/default";
}

function execCodex(account, payload) {
  return new Promise((resolve, reject) => {
    const outputFile = path.join(os.tmpdir(), `claw3d-codex-${randomUUID()}.txt`);
    const codexOutputFile = toCodexPath(outputFile);
    const codexWorkdir = toCodexPath(DEFAULT_WORKDIR);
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      EXEC_SANDBOX,
      "--cd",
      codexWorkdir,
      "--output-last-message",
      codexOutputFile,
      "-",
    ];
    if (shouldPassModel(payload.model)) {
      args.splice(1, 0, "--model", payload.model.trim());
    }

    const child = runCodex(account, args, { cwd: DEFAULT_WORKDIR });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      if (!settled) {
        settled = true;
        reject(new Error(`Codex execution timed out after ${EXEC_TIMEOUT_MS}ms.`));
      }
    }, EXEC_TIMEOUT_MS);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      let finalText = "";
      try {
        if (fs.existsSync(outputFile)) {
          finalText = fs.readFileSync(outputFile, "utf8").trim();
          fs.unlinkSync(outputFile);
        }
      } catch {}
      if (code !== 0) {
        reject(new Error((stderr || stdout || `Codex exited with status ${code}.`).trim()));
        return;
      }
      resolve(finalText || stdout.trim());
    });
    child.stdin?.end(buildPrompt(payload, account));
  });
}

async function handleChat(req, res) {
  let payload;
  try {
    payload = await readBody(req);
  } catch {
    jsonResponse(res, 400, { error: "Invalid JSON request body." });
    return;
  }

  const account = resolveAccountForPayload(payload);
  const status = statusForAccount(account);
  if (!status.loggedIn) {
    jsonResponse(res, 401, {
      error: `Codex account "${account.id}" is not logged in.`,
      account: { id: account.id, label: account.label },
      next: `Run: npm run codex-account -- login ${account.id}`,
    });
    return;
  }

  try {
    const text = await execCodex(account, payload);
    jsonResponse(res, 200, {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: payload.model || DEFAULT_MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: text,
          },
          finish_reason: "stop",
        },
      ],
      metadata: {
        provider: "codex-cli",
        accountId: account.id,
        accountLabel: account.label,
        sandbox: EXEC_SANDBOX,
      },
    });
  } catch (error) {
    jsonResponse(res, 502, {
      error: error instanceof Error ? error.message : "Codex execution failed.",
      account: { id: account.id, label: account.label },
    });
  }
}

function handleAccounts(_req, res) {
  jsonResponse(res, 200, accountStatuses());
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/health") return handleHealth(req, res);
  if (req.method === "GET" && url.pathname === "/state") return handleState(req, res);
  if (req.method === "GET" && url.pathname === "/registry") return handleRegistry(req, res);
  if (req.method === "GET" && url.pathname === "/accounts") return handleAccounts(req, res);
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") return handleChat(req, res);
  jsonResponse(res, 404, { error: "Not found." });
});

server.listen(ADAPTER_PORT, () => {
  console.log(`[codex-adapter] Listening on http://localhost:${ADAPTER_PORT}`);
  console.log(`[codex-adapter] Default workspace: ${DEFAULT_WORKDIR}`);
  console.log(`[codex-adapter] Accounts: ${listAccounts().map((account) => account.id).join(", ")}`);
});
