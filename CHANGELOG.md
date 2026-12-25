# Changelog

## 0.1.1 — 2026-12-26

- Fix module resolution when installed into a DSH profile: declare `@deepseek-ai/schemastery` 3.20.1 as a runtime dependency and `@deepseek-ai/dsh-tools` >=0.3.0-rc.5 as a peer dependency. Without them the plugin failed to import (`Cannot find package '@deepseek-ai/schemastery'`, then `Cannot find package '@deepseek-ai/dsh-tools'`) and stayed inactive.
- Verified on DSH 0.3.0-rc.5 (installed into a profile with the config port set to 8767): all ten `bridge_*` tools register, `/health` reports `service: "dsh-team-bus"`, and agent register → task create → claim → done → send → inbox round-trips end to end.

## 0.1.0 — 2026-12-26

First public release.

- Loopback HTTP broker under the `dsh-team-bus` service name (default `127.0.0.1:8766`) with a single JSON state file written atomically.
- Ten `bridge_*` tools: mailbox with per-agent read cursors, agent registry with task counts, and a shared task board (create, claim, update, reassign, terminal freeze).
- Config: `port`, `dataFile`, `agents` roster, `admins`.
- Shares a running bus instance when the port is already served by one; corrupt data files are reported and left untouched.
- Bilingual README, locale metadata (English / Simplified Chinese), icon and detail illustration.
