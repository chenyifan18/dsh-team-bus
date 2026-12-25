/**
 * dsh-team-bus — message + task store.
 *
 * All state lives in one plain JSON file. Every mutation is written atomically
 * (temp file + rename) before the call returns, so a crash cannot leave a
 * half-written file behind. Operations are synchronous: Node runs them one at
 * a time, which makes each check-then-write sequence atomic within the host
 * process.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const TASK_STATUSES = ['pending', 'claimed', 'done', 'failed', 'cancelled']
export const TERMINAL_STATUSES = ['done', 'cancelled']

export const LIMITS = {
  name: 32,
  role: 100,
  agentStatus: 40,
  meta: 2000,
  title: 200,
  body: 20000,
  result: 20000,
  text: 20000,
  limitMax: 200,
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/

/** Error caused by caller input; the broker maps it to HTTP 400. */
export class BusError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BusError'
  }
}

export function isValidName(value) {
  return typeof value === 'string' && NAME_RE.test(value)
}

function nowIso() {
  return new Date().toISOString()
}

function emptyState() {
  return {
    version: 1,
    nextMessageId: 1,
    nextTaskId: 1,
    messages: [],
    cursors: {},
    agents: {},
    tasks: [],
  }
}

function normalizeState(data, file) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`data file has an unexpected shape: ${file}`)
  }
  const state = emptyState()
  if (data.version !== undefined && data.version !== 1) {
    throw new Error(`unsupported data file version ${JSON.stringify(data.version)}: ${file}`)
  }
  state.messages = Array.isArray(data.messages) ? data.messages.filter((m) => m && typeof m === 'object') : []
  state.tasks = Array.isArray(data.tasks) ? data.tasks.filter((t) => t && typeof t === 'object') : []
  if (data.cursors && typeof data.cursors === 'object' && !Array.isArray(data.cursors)) {
    for (const [name, cursor] of Object.entries(data.cursors)) {
      if (isValidName(name) && Number.isInteger(cursor) && cursor >= 0) state.cursors[name] = cursor
    }
  }
  if (data.agents && typeof data.agents === 'object' && !Array.isArray(data.agents)) {
    for (const [name, agent] of Object.entries(data.agents)) {
      if (agent && typeof agent === 'object') state.agents[name] = { name, ...agent }
    }
  } else if (Array.isArray(data.agents)) {
    for (const agent of data.agents) {
      if (agent && typeof agent === 'object' && typeof agent.name === 'string') {
        state.agents[agent.name] = { ...agent }
      }
    }
  }
  const maxMessageId = state.messages.reduce((max, m) => (Number.isInteger(m.id) && m.id > max ? m.id : max), 0)
  const maxTaskId = state.tasks.reduce((max, t) => (Number.isInteger(t.id) && t.id > max ? t.id : max), 0)
  state.nextMessageId = Math.max(Number.isInteger(data.nextMessageId) ? data.nextMessageId : 1, maxMessageId + 1)
  state.nextTaskId = Math.max(Number.isInteger(data.nextTaskId) ? data.nextTaskId : 1, maxTaskId + 1)
  return state
}

function loadState(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyState()
    throw err
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`data file is not valid JSON (refusing to overwrite it): ${file}`)
  }
  return normalizeState(data, file)
}

export class TeamBus {
  /**
   * @param {object} options
   * @param {string} options.dataFile   Absolute path of the JSON state file.
   * @param {string[]} [options.agents] Allowed agent names; empty = any valid name.
   * @param {string[]} [options.admins] Names allowed to update or reassign any task.
   */
  constructor({ dataFile, agents = [], admins = [] } = {}) {
    if (typeof dataFile !== 'string' || !dataFile) throw new Error('dataFile is required')
    this.dataFile = dataFile
    this.roster = new Set(agents || [])
    this.admins = new Set(admins || [])
    this.state = loadState(dataFile)
  }

  save() {
    const dir = dirname(this.dataFile)
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.dataFile}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
    renameSync(tmp, this.dataFile)
  }

  // ---------------------------------------------------------------- checks

  checkName(name, field = 'agent') {
    if (!isValidName(name)) {
      throw new BusError(`${field} must be 1-32 characters of letters, digits, '_', '.', '-' and start with a letter or digit`)
    }
    if (this.roster.size > 0 && !this.roster.has(name)) {
      throw new BusError(`${field} must be one of the configured agents: ${[...this.roster].sort().join(', ')}`)
    }
    return name
  }

  checkText(value, field, max, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) throw new BusError(`${field} is required`)
      return undefined
    }
    if (typeof value !== 'string') throw new BusError(`${field} must be a string`)
    if ([...value].length > max) throw new BusError(`${field} must be <= ${max} characters`)
    return value
  }

  checkLimit(limit, fallback) {
    if (limit === undefined || limit === null) return fallback
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.limitMax) {
      throw new BusError(`limit must be an integer 1..${LIMITS.limitMax}`)
    }
    return limit
  }

  checkAfter(after) {
    if (after === undefined || after === null) return 0
    if (!Number.isInteger(after) || after < 0) throw new BusError('after must be an integer >= 0')
    return after
  }

  // ---------------------------------------------------------------- agents

  /** Register or update an agent. Omitted fields keep their previous values. */
  registerAgent(name, { role, status, meta } = {}) {
    this.checkName(name, 'name')
    const prev = this.state.agents[name]
    const next = {
      name,
      role: role === undefined || role === null ? (prev ? prev.role : '') : this.checkText(role, 'role', LIMITS.role),
      status: status === undefined || status === null ? (prev ? prev.status : 'idle') : this.checkText(status, 'status', LIMITS.agentStatus),
      last_seen: nowIso(),
      meta: meta === undefined || meta === null ? (prev ? prev.meta : '') : this.checkText(meta, 'meta', LIMITS.meta),
    }
    this.state.agents[name] = next
    this.save()
    return { ok: true, agent: next }
  }

  listAgents() {
    const counts = {}
    for (const task of this.state.tasks) {
      const byStatus = (counts[task.assignee] ||= {})
      byStatus[task.status] = (byStatus[task.status] || 0) + 1
    }
    const agents = Object.values(this.state.agents)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((agent) => ({ ...agent, tasks: counts[agent.name] || {} }))
    return { agents }
  }

  // -------------------------------------------------------------- messages

  send(from, to, text) {
    this.checkName(from, 'from')
    this.checkName(to, 'to')
    if (from === to) throw new BusError('from and to must differ')
    if (typeof text !== 'string' || !text.trim()) throw new BusError('text is required')
    if ([...text].length > LIMITS.text) throw new BusError(`text must be <= ${LIMITS.text} characters`)
    const id = this.state.nextMessageId++
    this.state.messages.push({ id, ts: nowIso(), from, to, text })
    this.save()
    return { ok: true, id }
  }

  listMessages(recipient, after = 0, limit = 50) {
    if (recipient !== undefined && recipient !== null && recipient !== '') this.checkName(recipient, 'for')
    const since = this.checkAfter(after)
    const max = this.checkLimit(limit, 50)
    const rows = this.state.messages
      .filter((m) => m.id > since && (!recipient || m.to === recipient))
      .sort((a, b) => a.id - b.id)
      .slice(0, max)
    return rows.map((m) => ({ id: m.id, ts: m.ts, from: m.from, to: m.to, text: m.text }))
  }

  getCursor(name) {
    this.checkName(name, 'for')
    return this.state.cursors[name] || 0
  }

  /** Advance a read cursor. It never moves backwards and never passes the latest message. */
  setCursor(name, lastId) {
    this.checkName(name, 'for')
    const maxId = this.state.nextMessageId - 1
    let target
    if (lastId === undefined || lastId === null) {
      target = maxId
    } else {
      if (!Number.isInteger(lastId) || lastId < 0) throw new BusError('id must be an integer >= 0')
      target = Math.min(lastId, maxId)
    }
    const current = this.state.cursors[name] || 0
    const next = Math.max(current, target)
    if (next !== current) {
      this.state.cursors[name] = next
      this.save()
    }
    return { ok: true, for: name, cursor: next }
  }

  unread(name, limit = 50) {
    this.checkName(name, 'for')
    const max = this.checkLimit(limit, 50)
    const cursor = this.state.cursors[name] || 0
    const messages = this.listMessages(name, cursor, max)
    return {
      for: name,
      cursor,
      messages,
      next_after: messages.length ? messages[messages.length - 1].id : cursor,
    }
  }

  // ----------------------------------------------------------------- tasks

  _requireTask(id) {
    if (!Number.isInteger(id) || id < 1) throw new BusError('id must be a positive integer')
    const task = this.state.tasks.find((t) => t.id === id)
    if (!task) throw new BusError(`no such task: ${id}`)
    return task
  }

  createTask({ from, assignee, title, body = '' } = {}) {
    this.checkName(from, 'from')
    this.checkName(assignee, 'assignee')
    if (typeof title !== 'string' || !title.trim()) throw new BusError('title is required')
    if ([...title].length > LIMITS.title) throw new BusError(`title must be <= ${LIMITS.title} characters`)
    if (body === undefined || body === null) body = ''
    if (typeof body !== 'string') throw new BusError('body must be a string')
    if ([...body].length > LIMITS.body) throw new BusError(`body must be <= ${LIMITS.body} characters`)
    const id = this.state.nextTaskId++
    const now = nowIso()
    const task = {
      id,
      ts: now,
      updated: now,
      from,
      assignee,
      title: title.trim(),
      body,
      status: 'pending',
      result: '',
    }
    this.state.tasks.push(task)
    this.save()
    return { ok: true, id, task: { ...task } }
  }

  listTasks({ assignee, status, limit = 100 } = {}) {
    if (assignee !== undefined && assignee !== null && assignee !== '') this.checkName(assignee, 'assignee')
    if (status !== undefined && status !== null && status !== '' && !TASK_STATUSES.includes(status)) {
      throw new BusError(`status must be one of: ${TASK_STATUSES.join(', ')}`)
    }
    const max = this.checkLimit(limit, 100)
    return this.state.tasks
      .filter((t) => (!assignee || t.assignee === assignee) && (!status || t.status === status))
      .sort((a, b) => b.id - a.id)
      .slice(0, max)
      .map((t) => ({ ...t }))
  }

  getTask(id) {
    if (!Number.isInteger(id) || id < 1) throw new BusError('id must be a positive integer')
    const task = this.state.tasks.find((t) => t.id === id)
    return task ? { ...task } : null
  }

  claimTask({ id, by } = {}) {
    this.checkName(by, 'by')
    const task = this._requireTask(id)
    if (task.assignee !== by) throw new BusError(`task is assigned to ${task.assignee || 'nobody'}`)
    if (task.status !== 'pending' && task.status !== 'claimed') {
      throw new BusError(`task is ${task.status}; only pending or claimed tasks can be claimed`)
    }
    if (task.status !== 'claimed') {
      task.status = 'claimed'
      task.updated = nowIso()
      this.save()
    }
    return { ok: true, task: { ...task } }
  }

  updateTask({ id, by, status, result, assignee } = {}) {
    this.checkName(by, 'by')
    const task = this._requireTask(id)
    if (status === null) status = undefined
    if (result === null) result = undefined
    if (assignee === null) assignee = undefined
    if (status !== undefined) {
      if (typeof status !== 'string' || !TASK_STATUSES.includes(status)) {
        throw new BusError(`status must be one of: ${TASK_STATUSES.join(', ')}`)
      }
    }
    if (result !== undefined) this.checkText(result, 'result', LIMITS.result)
    if (assignee !== undefined) this.checkName(assignee, 'assignee')

    const isAdmin = this.admins.has(by)
    const isCreator = task.from === by
    const isAssignee = task.assignee === by
    if (!isAdmin && !isCreator && !isAssignee) {
      throw new BusError('only the task creator, the assigned agent, or an admin can update this task')
    }
    if (assignee !== undefined && !isAdmin && !isCreator) {
      throw new BusError('only the task creator or an admin can reassign a task')
    }

    const newAssignee = assignee !== undefined ? assignee : task.assignee
    let newStatus = status !== undefined ? status : task.status
    const newResult = result !== undefined ? result : task.result
    // Reassigning a pending task implies the new assignee will work on it.
    if (assignee !== undefined && status === undefined && task.status === 'pending') newStatus = 'claimed'

    if (TERMINAL_STATUSES.includes(task.status)) {
      if (newAssignee !== task.assignee || newStatus !== task.status || newResult !== task.result) {
        throw new BusError(`task is closed (${task.status}); its assignee, status and result are frozen`)
      }
      return { ok: true, task: { ...task } }
    }

    task.assignee = newAssignee
    task.status = newStatus
    task.result = newResult
    task.updated = nowIso()
    this.save()
    return { ok: true, task: { ...task } }
  }

  summary() {
    return {
      messages: this.state.messages.length,
      tasks: this.state.tasks.length,
      agents: Object.keys(this.state.agents).length,
    }
  }
}
