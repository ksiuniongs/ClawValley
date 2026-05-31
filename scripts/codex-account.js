#!/usr/bin/env node
"use strict";

const {
  getAccount,
  listAccounts,
  loadRegistry,
  removeAccount,
  runCodex,
  setDefaultAccount,
  statusForAccount,
  upsertAccount,
} = require("../server/codex-account-store");

function usage() {
  console.log(`Usage:
  npm run codex-account -- list
  npm run codex-account -- status [account]
  npm run codex-account -- create <account> [--label "Name"] [--default]
  npm run codex-account -- login <account> [--label "Name"] [--default]
  npm run codex-account -- default <account>
  npm run codex-account -- logout <account>
  npm run codex-account -- remove <account>

Each account uses its own CODEX_HOME, so ChatGPT/Codex logins stay separate.`);
}

function readFlag(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] || "";
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function printAccount(account, registry) {
  const status = statusForAccount(account);
  const marker = registry.defaultAccountId === account.id ? "*" : " ";
  console.log(
    `${marker} ${account.id.padEnd(16)} ${status.loggedIn ? "logged-in " : "logged-out"} ${account.label} (${account.codexHome})`
  );
}

async function runInteractive(account, args) {
  await new Promise((resolve, reject) => {
    const child = runCodex(account, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`codex ${args.join(" ")} exited with status ${code}.`));
    });
  });
}

async function main() {
  const command = process.argv[2] || "list";
  const accountArg = process.argv[3];
  const label = readFlag("--label");
  const makeDefault = hasFlag("--default");

  switch (command) {
    case "list": {
      const registry = loadRegistry();
      for (const account of registry.accounts) printAccount(account, registry);
      break;
    }
    case "status": {
      const registry = loadRegistry();
      const accounts = accountArg ? [getAccount(accountArg)].filter(Boolean) : registry.accounts;
      for (const account of accounts) printAccount(account, registry);
      break;
    }
    case "create": {
      if (!accountArg) throw new Error("Missing account id.");
      const account = upsertAccount(accountArg, { label, makeDefault });
      console.log(`Created Codex account "${account.id}" at ${account.codexHome}`);
      break;
    }
    case "login": {
      if (!accountArg) throw new Error("Missing account id.");
      const account = upsertAccount(accountArg, { label, makeDefault });
      console.log(`Logging in Codex account "${account.id}" using CODEX_HOME=${account.codexHome}`);
      await runInteractive(account, ["login", "--device-auth"]);
      printAccount(account, loadRegistry());
      break;
    }
    case "default": {
      if (!accountArg) throw new Error("Missing account id.");
      const registry = setDefaultAccount(accountArg);
      console.log(`Default Codex account: ${registry.defaultAccountId}`);
      break;
    }
    case "logout": {
      if (!accountArg) throw new Error("Missing account id.");
      const account = getAccount(accountArg);
      if (!account) throw new Error(`Codex account "${accountArg}" does not exist.`);
      await runInteractive(account, ["logout"]);
      break;
    }
    case "remove": {
      if (!accountArg) throw new Error("Missing account id.");
      const registry = removeAccount(accountArg);
      console.log(`Removed Codex account "${accountArg}". Default: ${registry.defaultAccountId}`);
      break;
    }
    case "help":
    case "--help":
    case "-h":
      usage();
      break;
    default:
      usage();
      throw new Error(`Unknown command "${command}".`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
