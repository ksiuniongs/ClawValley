# Codex CLI Adapter

The Codex CLI adapter lets Claw3D use local Codex CLI login state instead of an API key.
It implements the `custom` runtime boundary:

- `GET /health`
- `GET /state`
- `GET /registry`
- `POST /v1/chat/completions`

## Start

```bash
npm run codex-adapter
npm run dev
```

Then connect Studio as a `Custom backend` at:

```text
http://localhost:17770
```

## Accounts

Each account maps to a separate `CODEX_HOME`, so multiple ChatGPT/Codex logins can coexist.

List accounts:

```bash
npm run codex-account -- list
```

Create and log in a new account:

```bash
npm run codex-account -- login work --label "Work" --default
```

Set the default account:

```bash
npm run codex-account -- default work
```

The initial `default` account reuses the current `CODEX_HOME` when available.
Additional accounts are stored under the Claw3D state directory.

## Runtime Settings

Optional environment variables:

```env
CODEX_ADAPTER_PORT=17770
CODEX_ADAPTER_MODEL=codex/default
CODEX_ADAPTER_MODELS=codex/default,gpt-5-codex
CODEX_ADAPTER_WORKDIR=/path/to/workspace
CODEX_ADAPTER_SANDBOX=read-only
CODEX_ADAPTER_TIMEOUT_MS=600000
CODEX_CLI_PATH=/path/to/codex
CODEX_CLI_USE_WSL=1
CLAW3D_CODEX_ACCOUNTS_DIR=/path/to/account-registry
```

`CODEX_ADAPTER_SANDBOX` defaults to `read-only`. Use `workspace-write` only when you want
Codex executions launched from Claw3D to edit files in the configured workspace.

On Windows, the adapter prefers the WSL Codex binary at `~/.codex/bin/wsl/codex`
when present. Set `CODEX_CLI_USE_WSL=0` to force the Windows `codex.exe` fallback.
