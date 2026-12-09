# OrgDeck

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

**OrgDeck** is a zero-dependency local orchestration console (pure Node.js 22 ESM + built-in `node:sqlite`) for running a virtual AI company across multiple native agent CLIs. Organize agents on an infinite org-chart canvas (**General Manager → Project Manager → Worker**) and coordinate heterogeneous CLI engines in one workspace:

- **Agy** — persistent bidirectional interactive `agy acp`
- **Codex** — persistent bidirectional interactive `codex app-server --stdio` (clean sandbox profile by default, isolating desktop plugins & redundant MCPs while keeping cloud connectors such as Gmail/Stripe)
- **Claude Code** — interactive persistent `claude` stream-JSON with native image input and live permission routing
- **OpenCode** — local `opencode run`
- **OpenCode SSH** — remote `opencode` orchestration over SSH without local source syncing

---

## Core Features

1. **Infinite Org-Chart Canvas & Live Collaboration**
   - Pan/zoom, auto-layout, drag-and-drop reporting lines, quick node search (`Ctrl+K`), global emergency stop, multimodal image/file attachments, and quote-reply to specific historical messages.
2. **Managerial Delegation via Built-in Native MCP (`agent_hub`)**
   - General Managers and Project Managers can create, configure, pause, or delete subordinates, dispatch tasks, inspect run logs, manage scheduled cron jobs, and trigger handoffs. Completed subordinates automatically report back up the chain with loop/depth circuit breakers.
3. **In-Flight Interaction & Escalating Approvals (Worker → Manager → GM → Human)**
   - Pause and respond live to command, file-edit, privilege, external-connector, and agent-question prompts on Agy / Codex / Claude Code; steer running turns mid-flight (`steer`).
   - Approvals route up the direct reporting chain by default (priority head-of-queue insertion, zero-wait escalation on failure/omission, optional queue-timeout escalation, and human override at any time). Only approvals escalated to the human trigger unread badges and desktop notifications.
4. **Context Freshness & Shift Handoff**
   - Tracks real per-session input token watermarks (`session_input_tokens` / `session_turns`), supporting one-click manual handoff and automatic lazy handoff on the next continuation task (generates a structured handoff memo → resets session → injects cleanly into the next turn, editable in the UI).
   - `send_task` supports 4 session modes: `continue` / `handoff` / `fresh` / `ephemeral`. Scheduled jobs and delegated approvals default to `ephemeral` to avoid polluting main threads while supporting on-demand lookup by `runId`.
5. **Platform Settings & Native CLI Upgrader**
   - SQLite-persisted hot-reload settings (callback chain depth limit, idle session reaper, approval timeout escalation, auto-handoff thresholds, default workspace).
   - Built-in version checker and safe one-click upgrader for installed native CLIs (pauses the target engine and drains idle workers before upgrading).

---

## Quick Start

Requires **Node.js 22.15+** and at least one supported native Agent CLI installed locally. No `npm install` is required (zero third-party dependencies).

```bash
git clone https://github.com/gyyxs88/orgdeck.git
cd orgdeck
npm start
```

Then open `http://127.0.0.1:18800` in your browser.

---

## Development & Production Isolation (Windows)

For daily local operations, keep the **development repository** isolated from the **production runtime directory**:

| Environment | Default Directory | Port | Data Directory | Start Command |
| :--- | :--- | :--- | :--- | :--- |
| **Development / Debug** | `<dev-dir>` (this repo) | `18801` | `<dev-dir>/data` | `npm run dev` |
| **Production (example)** | `D:\orgdeck` (customizable via `-TargetDir`) | `18800` | `<target-dir>/data` | Double-click `Start-OrgDeck.cmd` |

### Local Development & Testing

```powershell
# Dev mode (listens on http://127.0.0.1:18801, isolated from production)
npm run dev

# Full offline automated test suite (no external network required)
npm test
```

### One-Click Deployment to Production Directory

After committing changes in your dev repo, run:

```powershell
.\scripts\deploy.ps1
```

The script executes 6 safe steps:
1. Runs `npm test` (aborts if any test fails).
2. Probes production `/api/health` and blocks deployment if any agent is currently running (pass `-Force` to override).
3. Takes an online SQLite backup of `hub.sqlite` into `<target-dir>\backups\` (keeps the latest 10 snapshots).
4. Gracefully stops the existing production process.
5. Syncs runtime source files only (never overwrites `data/`, `backups/`, or `config.cmd`) and records `VERSION.json` with version and Git commit.
6. Starts the new production instance and verifies `/api/health`.

### Production Controls & Local Overrides

- Start: double-click `<target-dir>\Start-OrgDeck.cmd` (checks port and opens the browser).
- Stop: double-click `<target-dir>\Stop-OrgDeck.cmd`.
- Optional local overrides: create `<target-dir>\config.cmd` (git-ignored and preserved across deploys) to customize `PORT`, `AGENT_HUB_DATA_DIR`, etc.

---

## Security & Privacy

- Listens on loopback `127.0.0.1` by default and validates `Host` / `Origin` headers.
- **Trust Boundary**: OrgDeck is designed as a **single-user local desktop workbench**. Direct loopback (`127.0.0.1`) requests to standard console APIs do not require login for smooth local browser use, whereas remote access (reverse tunnel / Tailscale Serve) enforces Feishu verification code or fallback password authentication, and auto-approval rule management additionally requires an out-of-band admin token (`X-OrgDeck-Admin-Token`). Do not run untrusted multi-tenant agents without OS-user or container isolation.
- Runtime databases (`data/`), backups (`backups/`), local environment configs (`.env` / `config.cmd`), and local collaboration rules (`AGENTS.md`) are listed in `.gitignore` and should never be committed.

---

## License

[MIT](./LICENSE)
