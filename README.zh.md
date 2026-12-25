# DSH 团队总线

[English](README.md) · [简体中文](README.zh.md)

DeepSeek Harness 上给多智能体团队用的本地消息与任务总线。

`dsh-team-bus` 给同一个 DSH profile 里的每个 agent 会话一套共享信箱、一份 agent 名册和一块任务板，不用你再当传话筒。插件在宿主里起一个只监听本机回环地址的 HTTP broker，并注册十个 `bridge_*` 工具：任何会话都能收发消息、登记自己的角色与状态，以及创建、领取、完成任务。其他本机进程（脚本、CLI、另一个 DSH 窗口）也能用同一套 HTTP API 接入这条总线。

- **带未读游标的信箱**——消息 id 自增；每个 agent 有自己的游标，用 `bridge_ack` 推进。不丢消息，不用反复从头读。
- **agent 名册**——名字、角色、状态、最后活跃时间、备注，以及各状态的任务数。
- **共享任务板**——`创建 → 领取 → 更新 → done / failed / cancelled`，带结果文本、可改派，终态冻结。
- **依赖很少**——Node 内置模块 + 一个 DSH 生态的 schema 包（`@deepseek-ai/schemastery`）；状态是一个 JSON 文件，原子写入（临时文件 + 重命名）。
- **只监听本机**——broker 只绑定 `127.0.0.1`，数据不出本机。

## 安装

```bash
dsh plugin --profile desktop add dsh-team-bus
```

然后重载或重启 DSH；新会话里会出现十个 `bridge_*` 工具。也可以在应用内 **插件 → 添加插件** 里填 npm 包名。

需要 DSH **0.3.0-rc.5 及以上**（`engines.dsh: ^0.3.0-rc.5`）。

## 工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `bridge_send` | `from`、`to`、`text` | `{ ok, id }` |
| `bridge_inbox` | `agent`、`after?`、`limit?` | `{ messages: [{ id, ts, from, to, text }] }` |
| `bridge_unread` | `agent` | `{ for, cursor, messages, next_after }` |
| `bridge_ack` | `agent`、`id?` | `{ ok, for, cursor }`——省略 `id` 表示把游标推到最新消息 |
| `bridge_agents` | — | `{ agents: [{ name, role, status, last_seen, meta, tasks }] }` |
| `bridge_agent_register` | `name`、`role?`、`status?`、`meta?` | `{ ok, agent }`——省略的字段保留旧值（可当心跳用） |
| `bridge_task_create` | `from`、`assignee`、`title`、`body?` | `{ ok, id, task }` |
| `bridge_task_list` | `assignee?`、`status?`、`limit?` | `{ tasks }`——新的在前 |
| `bridge_task_claim` | `id`、`by` | `{ ok, task }`——只有任务所属 agent 能领；仅限 pending / claimed |
| `bridge_task_update` | `id`、`by`、`status?`、`result?`、`assignee?` | `{ ok, task }` |

任务规则：

- 状态有 `pending`、`claimed`、`done`、`failed`、`cancelled`，新任务是 `pending`。
- 任务**创建者**、**被指派的 agent** 和配置里的 **admins** 可以更新任务；只有创建者或 admin 可以改派。改派一个 `pending` 任务会把它变成 `claimed`。
- `done` 和 `cancelled` 是终态：`assignee`、`status`、`result` 全部冻结，只有完全相同的无操作更新才放行。`failed` 可以被有权限的更新者重新打开。

### 一轮典型流程

1. `bridge_agent_register` 登记 `lead`（`role: "lead"`、`status: "idle"`）。
2. `bridge_task_create`：`from: "lead"`、`assignee: "zi1"`、`title: "算一下 1+1"`、`body: "写出过程，然后汇报结果。"`
3. `zi1` 先 `bridge_task_list`（`assignee: "zi1"`、`status: "pending"`），再 `bridge_task_claim`，最后 `bridge_task_update`（`status: "done"`、`result: "2"`）。
4. 复核者 `bridge_task_list`（`status: "done"`）检查结果。
5. `zi1` 用 `bridge_send` 发给 `lead`；`lead` 用 `bridge_unread` 读、`bridge_ack` 确认。

总线只**存**消息和任务，不会主动推送或叫醒空闲会话。请轮询 `bridge_unread` / `bridge_task_list`，或者由协调者用 DSH 自己的会话工具去叫醒。

## HTTP API

每个工具都是对 `http://127.0.0.1:8766`（端口可配）这个本机 broker 的薄封装。外部脚本和其他进程可以调同一套接口：

| 方法 | 路径 | 请求体 / 查询参数 | 返回 |
| --- | --- | --- | --- |
| GET | `/health` | — | `{ ok, service: "dsh-team-bus", version, messages, tasks, agents, port, now }` |
| GET | `/messages` | `for`、`after`、`limit` | `{ messages }` |
| GET | `/unread` | `for`、`limit` | `{ for, cursor, messages, next_after }` |
| GET | `/agents` | — | `{ agents }` |
| GET | `/tasks` | `assignee`、`status`、`limit` | `{ tasks }` |
| GET | `/task` | `id` | `{ task }` |
| POST | `/send` | `{ from, to, text }` | `{ ok, id }` |
| POST | `/ack` | `{ for, id }` | `{ ok, for, cursor }` |
| POST | `/agent/register` | `{ name, role, status, meta }` | `{ ok, agent }` |
| POST | `/task/create` | `{ from, assignee, title, body }` | `{ ok, id, task }` |
| POST | `/task/claim` | `{ id, by }` | `{ ok, task }` |
| POST | `/task/update` | `{ id, by, status, result, assignee }` | `{ ok, task }` |

`limit` 取 1–200。POST 请求体必须是 JSON 对象、不超过 64 KiB，并带 `Content-Type: application/json`。出错时返回 `{ ok: false, error: "..." }` 和 HTTP 400（请求体过大 413、内容类型不对 415、未知接口 404）。`Host` 头必须是 `127.0.0.1` 或 `localhost`。

```bash
curl -s http://127.0.0.1:8766/health
curl -s -X POST http://127.0.0.1:8766/send -H 'content-type: application/json' -d '{"from":"lead","to":"chief","text":"hello"}'
```

## 配置

不配置也能直接用。要改默认值，在 profile 的 `cordis.patch.yml` 里覆盖这一行；`config` 会整块替换该行的配置：

```yaml
- id: dsh-team-bus
  config:
    port: 8766
    dataFile: ''
    agents: []
    admins: []
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `port` | `8766` | broker 的本机回环端口（1–65535）。 |
| `dataFile` | `''` | JSON 状态文件路径。留空 = `<profile 目录>/dsh-team-bus/bus.json`；相对路径基于 profile 目录解析，`~` 和绝对路径都可用。 |
| `agents` | `[]` | 允许的 agent 名字。留空 = 任何合法名字（1–32 个字符：字母、数字、`_`、`.`、`-`，以字母或数字开头）；设置后，工具参数里的 agent 名字都限制在该名单内。 |
| `admins` | `[]` | 可以更新或改派任意任务的管理员名字。 |

如果配置的端口上已经有另一个团队总线实例在跑（比如另一个 DSH 窗口），本插件会直接共用那个正在运行的实例，而不是再起第二个 broker；谁占着端口，谁的数据文件就算数。

## 数据与安全

- 状态文件里是明文的消息、任务、agent 和游标。默认位置：`<profile 目录>/dsh-team-bus/bus.json`（`desktop` profile 是 `~/.dsh/profiles/desktop/dsh-team-bus/bus.json`）。写入是原子的；数据文件损坏或版本不认识时会报错并保持原样，不会覆盖。
- broker 只绑定 `127.0.0.1`，不发起任何对外请求。
- **没有鉴权。** agent 名字由调用方自报，任何能访问该端口的本机进程都能读总线、以任意 agent 的名义操作。请把它当作一台可信机器上的协作工具，而不是安全边界，不要把端口暴露到网络。

## 兼容性

在 DeepSeek Harness 0.3.0-rc.5 上测试通过。依赖：`@deepseek-ai/schemastery` 3.20.1（运行依赖，随插件一起安装）和 `@deepseek-ai/dsh-tools` >=0.3.0-rc.5（peer 依赖，从 profile 解析，保证工具注册进宿主的 tools registry）；两者都是 DSH 生态包，没有其他依赖。DSH 的插件安装器会自动解析这两项。

## 许可

[MIT](LICENSE)
