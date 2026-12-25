# DSH Team Bus

[English](README.md) · [简体中文](README.zh.md)

A local message and task bus for multi-agent teams in DeepSeek Harness.

`dsh-team-bus` gives every agent session in a DSH profile a shared mailbox, an agent registry and a task board, without you relaying messages between them. The plugin starts a small loopback-only HTTP broker inside the host and registers ten `bridge_*` tools, so any session can send and read messages, register its role and status, and create, claim and finish tasks. Any other local process (a script, a CLI, another DSH window) can use the same HTTP API to join the bus.

- **Mailbox with read cursors** — messages have incrementing ids; each agent keeps its own cursor, advanced with `bridge_ack`. Nothing is lost and nothing needs re-reading.
- **Agent registry** — name, role, status, last seen, note; task counts per status.
- **Shared task board** — `create → claim → update → done / failed / cancelled`, with a result text, reassignment, and frozen terminal states.
- **Small footprint** — Node built-ins plus one DSH-ecosystem schema package (`@deepseek-ai/schemastery`); the state is one JSON file written atomically (temp file + rename).
- **Loopback only** — the broker binds `127.0.0.1`; nothing leaves the machine.

## Install

```bash
dsh plugin --profile desktop add dsh-team-bus
```

Then reload or restart DSH; new sessions see the ten `bridge_*` tools. From the app, **Plugins → Add plugin** accepts the npm package name too.

Requires DSH **0.3.0-rc.5 or newer** (`engines.dsh: ^0.3.0-rc.5`).

## Tools

| Tool | Parameters | Returns |
| --- | --- | --- |
| `bridge_send` | `from`, `to`, `text` | `{ ok, id }` |
| `bridge_inbox` | `agent`, `after?`, `limit?` | `{ messages: [{ id, ts, from, to, text }] }` |
| `bridge_unread` | `agent` | `{ for, cursor, messages, next_after }` |
| `bridge_ack` | `agent`, `id?` | `{ ok, for, cursor }` — omit `id` to mark everything up to the latest message as read |
| `bridge_agents` | — | `{ agents: [{ name, role, status, last_seen, meta, tasks }] }` |
| `bridge_agent_register` | `name`, `role?`, `status?`, `meta?` | `{ ok, agent }` — omitted fields keep their previous values (heartbeat) |
| `bridge_task_create` | `from`, `assignee`, `title`, `body?` | `{ ok, id, task }` |
| `bridge_task_list` | `assignee?`, `status?`, `limit?` | `{ tasks }` — newest first |
| `bridge_task_claim` | `id`, `by` | `{ ok, task }` — only the assignee; pending or claimed |
| `bridge_task_update` | `id`, `by`, `status?`, `result?`, `assignee?` | `{ ok, task }` |

Task rules:

- Statuses are `pending`, `claimed`, `done`, `failed`, `cancelled`. A new task starts `pending`.
- The task **creator**, the **assigned agent**, and configured **admins** may update a task; only the creator or an admin may reassign it. Reassigning a `pending` task moves it to `claimed`.
- `done` and `cancelled` are terminal: `assignee`, `status` and `result` are frozen, and only an identical no-op update is accepted. `failed` can be reopened by an authorized updater.

### A typical round

1. `bridge_agent_register` `lead` with `role: "lead"`, `status: "idle"`.
2. `bridge_task_create` `from: "lead"`, `assignee: "zi1"`, `title: "Compute 1+1"`, `body: "Show your work, then report the result."`
3. `zi1` calls `bridge_task_list` (`assignee: "zi1"`, `status: "pending"`), then `bridge_task_claim`, then `bridge_task_update` with `status: "done"`, `result: "2"`.
4. A reviewer calls `bridge_task_list` (`status: "done"`) and checks the results.
5. `bridge_send` from `zi1` to `lead`; `lead` calls `bridge_unread` and `bridge_ack`.

The bus **stores** messages and tasks; it does not push or wake an idle session. Poll `bridge_unread` / `bridge_task_list`, or let your coordinator wake sessions with DSH's own session tools.

## HTTP API

Every tool is a thin wrapper over the loopback broker at `http://127.0.0.1:8766` (change the port in the config). External scripts and other processes can call the same endpoints:

| Method | Path | Body / Query | Result |
| --- | --- | --- | --- |
| GET | `/health` | — | `{ ok, service: "dsh-team-bus", version, messages, tasks, agents, port, now }` |
| GET | `/messages` | `for`, `after`, `limit` | `{ messages }` |
| GET | `/unread` | `for`, `limit` | `{ for, cursor, messages, next_after }` |
| GET | `/agents` | — | `{ agents }` |
| GET | `/tasks` | `assignee`, `status`, `limit` | `{ tasks }` |
| GET | `/task` | `id` | `{ task }` |
| POST | `/send` | `{ from, to, text }` | `{ ok, id }` |
| POST | `/ack` | `{ for, id }` | `{ ok, for, cursor }` |
| POST | `/agent/register` | `{ name, role, status, meta }` | `{ ok, agent }` |
| POST | `/task/create` | `{ from, assignee, title, body }` | `{ ok, id, task }` |
| POST | `/task/claim` | `{ id, by }` | `{ ok, task }` |
| POST | `/task/update` | `{ id, by, status, result, assignee }` | `{ ok, task }` |

`limit` is 1–200. POST bodies must be JSON objects of at most 64 KiB with `Content-Type: application/json`. Errors come back as `{ ok: false, error: "..." }` with HTTP 400 (413 for an oversized body, 415 for a wrong content type, 404 for an unknown endpoint). The `Host` header must name `127.0.0.1` or `localhost`.

```bash
curl -s http://127.0.0.1:8766/health
curl -s -X POST http://127.0.0.1:8766/send -H 'content-type: application/json' -d '{"from":"lead","to":"chief","text":"hello"}'
```

## Configuration

No configuration is required. Override the row in your profile's `cordis.patch.yml`; `config` replaces the row's config wholesale:

```yaml
- id: dsh-team-bus
  config:
    port: 8766
    dataFile: ''
    agents: []
    admins: []
```

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `8766` | Loopback port of the broker (1–65535). |
| `dataFile` | `''` | Path of the JSON state file. Empty means `<profile dir>/dsh-team-bus/bus.json`; a relative path resolves against the profile directory, `~` and absolute paths work. |
| `agents` | `[]` | Allowed agent names. Empty accepts any valid name (1–32 characters: letters, digits, `_`, `.`, `-`, starting with a letter or digit). When set, every agent name in tool arguments is restricted to this list. |
| `admins` | `[]` | Names that may update or reassign any task, even when they are neither its creator nor its assignee. |

If the configured port is already served by another team bus instance (for example another DSH window), the plugin shares that running instance instead of starting a second broker; the instance that owns the port owns the data file.

## Data and security

- The state file holds messages, tasks, agents and cursors as plain text. Default location: `<profile dir>/dsh-team-bus/bus.json` (for the `desktop` profile, `~/.dsh/profiles/desktop/dsh-team-bus/bus.json`). Writes are atomic; a corrupt or unknown data file is reported and left untouched instead of being overwritten.
- The broker binds `127.0.0.1` only and makes no outbound requests.
- **There is no authentication.** Agent names are self-declared, so any local process that can reach the port can read the bus and act as any agent. Treat it as a coordination tool on a single machine you trust, not as a security boundary, and do not expose the port to a network.

## Compatibility

Tested on DeepSeek Harness 0.3.0-rc.5. Dependencies: `@deepseek-ai/schemastery` 3.20.1 (declared as a runtime dependency, so it is installed alongside the plugin) and `@deepseek-ai/dsh-tools` >=0.3.0-rc.5 (declared as a peer dependency and resolved from the profile, so the plugin registers into the host's tools registry). Both are DSH ecosystem packages; there are no other dependencies. DSH's plugin installer resolves both automatically.

## License

[MIT](LICENSE)
