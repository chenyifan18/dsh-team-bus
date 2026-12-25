/**
 * dsh-team-bus — a local message and task bus for multi-agent teams in DeepSeek Harness.
 *
 * On activation the plugin opens a small JSON store and starts a loopback-only HTTP
 * broker (default 127.0.0.1:8766). It then registers ten bridge_* tools in the shared
 * tools registry, so every agent session of the profile can exchange mailbox messages,
 * register itself, and run a shared task board. Other local processes can use the same
 * HTTP API (see README).
 *
 * Tools: bridge_send, bridge_inbox, bridge_unread, bridge_ack, bridge_agents,
 *        bridge_agent_register, bridge_task_create, bridge_task_list,
 *        bridge_task_claim, bridge_task_update
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { TeamBus, isValidName } from './lib/store.js'
import { createBrokerServer, probeBus } from './lib/broker.js'

export const name = 'dsh-team-bus'
export const inject = ['tools']

const VERSION = '0.1.1'
const TEXT_MAX_CHARS = 20000
const TITLE_MAX_CHARS = 200
const TASK_STATUS = ['pending', 'claimed', 'done', 'failed', 'cancelled']

export const Config = z.object({
  port: z.number().default(8766),
  dataFile: z.string().default(''),
  agents: z.array(z.string()).default([]),
  admins: z.array(z.string()).default([]),
})

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

function baseDir() {
  const env = process.env.DSH_PROFILE_DIR
  return typeof env === 'string' && env.trim() ? env : join(homedir(), '.dsh')
}

function resolveDataFile(configured) {
  if (typeof configured === 'string' && configured.trim()) {
    const p = expandHome(configured.trim())
    return isAbsolute(p) ? p : join(baseDir(), p)
  }
  return join(baseDir(), 'dsh-team-bus', 'bus.json')
}

function intArg(v, field, min, max) {
  if (v === undefined || v === null) return undefined
  if (!Number.isInteger(v)) throw new Error(field + ' must be an integer')
  if (min !== undefined && v < min) throw new Error(field + ' must be >= ' + min)
  if (max !== undefined && v > max) throw new Error(field + ' must be <= ' + max)
  return v
}

function maxChars(v, field, max) {
  if (v !== undefined && v !== null && [...v].length > max) throw new Error(field + ' must be <= ' + max + ' characters')
}

const textOutput = {
  // DSH requires explicit additionalProperties on every object node.
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

export function apply(ctx, config = {}) {
  const port = config.port === undefined || config.port === null ? 8766 : config.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('dsh-team-bus: port must be an integer 1..65535')
  const agents = Array.isArray(config.agents) ? config.agents.slice() : []
  const admins = Array.isArray(config.admins) ? config.admins.slice() : []
  for (const [field, list] of [['agents', agents], ['admins', admins]]) {
    for (const entry of list) {
      if (!isValidName(entry)) throw new Error('dsh-team-bus: ' + field + ' contains an invalid agent name: ' + JSON.stringify(entry))
    }
  }
  const dataFile = resolveDataFile(config.dataFile)
  const log = (...args) => console.error('[dsh-team-bus]', ...args)

  let bus = null
  let initError = null
  try {
    bus = new TeamBus({ dataFile, agents, admins })
  } catch (err) {
    initError = err
    log('cannot open data store:', err && err.message ? err.message : String(err))
  }

  const base = 'http://127.0.0.1:' + port
  let ready = Promise.resolve()

  if (bus) {
    ctx.effect(() => {
      let server = null
      let disposed = false
      ready = (async () => {
        try {
          const created = createBrokerServer({ bus, port, version: VERSION, log })
          await new Promise((resolve, reject) => {
            const onError = (err) => reject(err)
            created.once('error', onError)
            created.listen(port, '127.0.0.1', () => {
              created.removeListener('error', onError)
              resolve()
            })
          })
          if (disposed) {
            try { created.close() } catch {}
            return
          }
          server = created
          log('bus listening on 127.0.0.1:' + port + ' (data: ' + dataFile + ')')
        } catch (err) {
          if (err && err.code === 'EADDRINUSE') {
            const health = await probeBus(port)
            if (health) {
              log('port ' + port + ' already serves a team bus — sharing the running instance')
              return
            }
            log('port ' + port + ' is in use by something that is not a team bus — bridge_* tools will fail until the port is free')
            return
          }
          log('failed to start the bus server:', err && err.message ? err.message : String(err))
        }
      })()
      return () => {
        disposed = true
        if (server) {
          try { server.close() } catch {}
          server = null
        }
      }
    })
  }

  async function call(method, path, body) {
    await ready
    let res
    try {
      res = await fetch(base + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      })
    } catch (err) {
      const cause = err && err.message ? err.message : String(err)
      const why = initError ? (' — data store error: ' + (initError.message || String(initError))) : ''
      throw new Error('team bus unreachable on ' + base + ' (' + cause + ')' + why)
    }
    const text = await res.text()
    if (!res.ok) {
      let message = text
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed.error === 'string') message = parsed.error
      } catch {}
      throw new Error('team bus HTTP ' + res.status + ': ' + String(message).slice(0, 400))
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('team bus returned non-JSON (HTTP ' + res.status + '): ' + text.slice(0, 200))
    }
  }

  const register = (definition) => {
    try {
      ctx.tools.register(defineTool(definition))
    } catch (err) {
      log('failed to register ' + (definition && definition.name) + ':', err && err.message ? err.message : String(err))
    }
  }

  // When a roster is configured, the model sees it in the tool schema; otherwise any valid name works.
  const nameParam = (description, required = true, enumList = agents) => {
    const param = { type: 'string', description }
    if (required) param.required = true
    if (enumList.length > 0) param.enum = enumList
    return param
  }

  register({
    name: 'bridge_send',
    description: 'Send a mailbox message on the local team bus. The message is stored with an incrementing id for the recipient to read with bridge_unread or bridge_inbox.',
    parameters: {
      from: nameParam('Sender agent name.'),
      to: nameParam('Recipient agent name (must differ from the sender).'),
      text: { type: 'string', required: true, description: 'Message text; max 20000 characters.' },
    },
    output: textOutput,
    async execute(args) {
      if (args.from === args.to) throw new Error('from and to must differ')
      maxChars(args.text, 'text', TEXT_MAX_CHARS)
      return call('POST', '/send', { from: args.from, to: args.to, text: args.text })
    },
  })

  register({
    name: 'bridge_inbox',
    description: 'Read messages addressed to an agent. Use after to page through message ids; use bridge_ack to advance the agent\'s stored read cursor.',
    parameters: {
      agent: nameParam('Whose mailbox to read.'),
      after: { type: 'integer', description: 'Only messages with id > after (integer >= 0, default 0).' },
      limit: { type: 'integer', description: 'Max messages (integer 1-200, default 50).' },
    },
    output: textOutput,
    async execute(args) {
      const after = intArg(args.after, 'after', 0)
      const limit = intArg(args.limit, 'limit', 1, 200)
      const q = new URLSearchParams({ for: args.agent, after: String(after ?? 0), limit: String(limit ?? 50) })
      return call('GET', '/messages?' + q.toString())
    },
  })

  register({
    name: 'bridge_unread',
    description: 'Read the messages an agent has not acknowledged yet, using its stored read cursor. Does not advance the cursor.',
    parameters: {
      agent: nameParam('Whose unread messages to read.'),
    },
    output: textOutput,
    async execute(args) {
      return call('GET', '/unread?for=' + encodeURIComponent(args.agent))
    },
  })

  register({
    name: 'bridge_ack',
    description: 'Advance an agent\'s read cursor to a message id. The cursor never moves backwards; omit id to mark everything up to the latest message as read.',
    parameters: {
      agent: nameParam('Whose read cursor to advance.'),
      id: { type: 'integer', description: 'Advance to this message id (integer >= 0; larger ids are clamped to the latest message).' },
    },
    output: textOutput,
    async execute(args) {
      const body = { for: args.agent }
      if (args.id !== undefined) body.id = intArg(args.id, 'id', 0)
      return call('POST', '/ack', body)
    },
  })

  register({
    name: 'bridge_agents',
    description: 'List the agents registered on the local team bus, with role, status, last_seen, note and task counts per status.',
    parameters: {},
    output: textOutput,
    async execute() {
      return call('GET', '/agents')
    },
  })

  register({
    name: 'bridge_agent_register',
    description: 'Register an agent on the team bus or update its role, status and note (heartbeat). Omitted fields keep their previous values.',
    parameters: {
      name: nameParam('Agent name to register or update.'),
      role: { type: 'string', description: 'Short role label; max 100 characters.' },
      status: { type: 'string', description: 'Short status such as idle, working, waiting, offline; max 40 characters.' },
      meta: { type: 'string', description: 'Free-form note; max 2000 characters.' },
    },
    output: textOutput,
    async execute(args) {
      maxChars(args.role, 'role', 100)
      maxChars(args.status, 'status', 40)
      maxChars(args.meta, 'meta', 2000)
      return call('POST', '/agent/register', args)
    },
  })

  register({
    name: 'bridge_task_create',
    description: 'Create a task on the shared task board for an agent. The task starts in status pending; the assignee claims it with bridge_task_claim and reports with bridge_task_update.',
    parameters: {
      from: nameParam('Agent creating the task.'),
      assignee: nameParam('Agent the task is assigned to.'),
      title: { type: 'string', required: true, description: 'Short task title; max 200 characters.' },
      body: { type: 'string', description: 'Task details; max 20000 characters.' },
    },
    output: textOutput,
    async execute(args) {
      if (!args.title.trim()) throw new Error('title must not be empty')
      maxChars(args.title, 'title', TITLE_MAX_CHARS)
      maxChars(args.body, 'body', TEXT_MAX_CHARS)
      return call('POST', '/task/create', { from: args.from, assignee: args.assignee, title: args.title, body: args.body ?? '' })
    },
  })

  register({
    name: 'bridge_task_list',
    description: 'List tasks on the shared task board, newest first, optionally filtered by assignee and/or status.',
    parameters: {
      assignee: nameParam('Only tasks assigned to this agent.', false),
      status: { type: 'string', enum: TASK_STATUS, description: 'Only tasks in this status.' },
      limit: { type: 'integer', description: 'Max tasks (integer 1-200, default 100).' },
    },
    output: textOutput,
    async execute(args) {
      const limit = intArg(args.limit, 'limit', 1, 200)
      const q = new URLSearchParams()
      if (args.assignee) q.set('assignee', args.assignee)
      if (args.status) q.set('status', args.status)
      if (limit !== undefined) q.set('limit', String(limit))
      const qs = q.toString()
      return call('GET', '/tasks' + (qs ? '?' + qs : ''))
    },
  })

  register({
    name: 'bridge_task_claim',
    description: 'Claim a pending task as its assigned agent, moving it to status claimed.',
    parameters: {
      id: { type: 'integer', required: true, description: 'Task id (integer >= 1).' },
      by: nameParam('Agent claiming the task; must be the assignee.'),
    },
    output: textOutput,
    async execute(args) {
      return call('POST', '/task/claim', { id: intArg(args.id, 'id', 1), by: args.by })
    },
  })

  register({
    name: 'bridge_task_update',
    description: 'Update a task: set status and/or result, or reassign it. Allowed for the task creator, the assigned agent, or an admin (config.admins); only the creator or an admin may reassign. Terminal states done and cancelled are frozen: no assignee, status or result change is accepted after that.',
    parameters: {
      id: { type: 'integer', required: true, description: 'Task id (integer >= 1).' },
      by: nameParam('Agent making the update.'),
      status: { type: 'string', enum: TASK_STATUS, description: 'New status: pending, claimed, done, failed or cancelled.' },
      result: { type: 'string', description: 'Result or report text; max 20000 characters. Rejected after done or cancelled.' },
      assignee: nameParam('Reassign the task to this agent (creator or admin only).', false),
    },
    output: textOutput,
    async execute(args) {
      const body = { id: intArg(args.id, 'id', 1), by: args.by }
      if (args.status !== undefined) body.status = args.status
      if (args.result !== undefined) {
        maxChars(args.result, 'result', TEXT_MAX_CHARS)
        body.result = args.result
      }
      if (args.assignee !== undefined) body.assignee = args.assignee
      return call('POST', '/task/update', body)
    },
  })
}
