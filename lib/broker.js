/**
 * dsh-team-bus — loopback HTTP broker.
 *
 * Serves the message + task API on 127.0.0.1 only. The same API is used by
 * the bridge_* tools and by any other local process (scripts, CLIs, other
 * DSH windows) that wants to join the bus.
 */
import { createServer } from 'node:http'
import { BusError, TASK_STATUSES } from './store.js'

export const SERVICE_NAME = 'dsh-team-bus'
export const MAX_BODY_BYTES = 64 * 1024

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function httpError(status, message) {
  const err = new Error(message)
  err.httpStatus = status
  return err
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(httpError(413, `request body too large (max ${MAX_BODY_BYTES} bytes)`))
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        finish(httpError(413, `request body too large (max ${MAX_BODY_BYTES} bytes)`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (err) => finish(err))
    req.on('aborted', () => finish(httpError(400, 'request aborted')))
  })
}

function asObject(text) {
  let data
  try {
    data = JSON.parse(text || '{}')
  } catch {
    throw httpError(400, 'request body must be valid JSON')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw httpError(400, 'request body must be a JSON object')
  }
  return data
}

function intParam(searchParams, name, fallback) {
  const raw = searchParams.get(name)
  if (raw === null) return fallback
  if (!/^-?\d+$/.test(raw)) throw new BusError(`${name} must be an integer`)
  return Number(raw)
}

export function createBrokerServer({ bus, port, version = '0.0.0', log = () => {} }) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])

  const handle = async (req, res) => {
    try {
      const host = String(req.headers.host || '').toLowerCase()
      if (!allowedHosts.has(host)) {
        sendJson(res, 403, { ok: false, error: 'forbidden host' })
        return
      }
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      const path = url.pathname

      if (req.method === 'GET') {
        if (path === '/health') {
          const counts = bus.summary()
          sendJson(res, 200, {
            ok: true,
            service: SERVICE_NAME,
            version,
            messages: counts.messages,
            tasks: counts.tasks,
            agents: counts.agents,
            port,
            now: new Date().toISOString(),
          })
          return
        }
        if (path === '/messages') {
          const recipient = url.searchParams.get('for') || undefined
          const after = intParam(url.searchParams, 'after', 0)
          const limit = intParam(url.searchParams, 'limit', 50)
          sendJson(res, 200, { messages: bus.listMessages(recipient, after, limit) })
          return
        }
        if (path === '/unread') {
          const recipient = url.searchParams.get('for')
          if (!recipient) throw new BusError('for is required')
          const limit = intParam(url.searchParams, 'limit', 50)
          sendJson(res, 200, bus.unread(recipient, limit))
          return
        }
        if (path === '/agents') {
          sendJson(res, 200, bus.listAgents())
          return
        }
        if (path === '/tasks') {
          const assignee = url.searchParams.get('assignee') || undefined
          const status = url.searchParams.get('status') || undefined
          const limit = intParam(url.searchParams, 'limit', 100)
          sendJson(res, 200, { tasks: bus.listTasks({ assignee, status, limit }) })
          return
        }
        if (path === '/task') {
          const id = intParam(url.searchParams, 'id', NaN)
          const task = bus.getTask(id)
          if (task === null) sendJson(res, 404, { ok: false, error: 'no such task' })
          else sendJson(res, 200, { task })
          return
        }
        sendJson(res, 404, { ok: false, error: 'unknown endpoint' })
        return
      }

      if (req.method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
          return
        }
        let body
        try {
          body = asObject(await readBody(req))
        } catch (err) {
          const status = err && err.httpStatus ? err.httpStatus : 400
          if (status === 413) res.setHeader('connection', 'close')
          sendJson(res, status, { ok: false, error: err && err.message ? err.message : 'bad request' })
          // Drain (and discard) whatever is left of an oversized body so the
          // 413 response can be delivered without resetting the connection.
          req.resume()
          return
        }
        if (path === '/send') {
          sendJson(res, 200, bus.send(body.from, body.to, body.text))
          return
        }
        if (path === '/ack') {
          sendJson(res, 200, bus.setCursor(body.for, body.id))
          return
        }
        if (path === '/agent/register') {
          sendJson(res, 200, bus.registerAgent(body.name, { role: body.role, status: body.status, meta: body.meta }))
          return
        }
        if (path === '/task/create') {
          sendJson(res, 200, bus.createTask({ from: body.from, assignee: body.assignee, title: body.title, body: body.body }))
          return
        }
        if (path === '/task/claim') {
          sendJson(res, 200, bus.claimTask({ id: body.id, by: body.by }))
          return
        }
        if (path === '/task/update') {
          sendJson(res, 200, bus.updateTask({ id: body.id, by: body.by, status: body.status, result: body.result, assignee: body.assignee }))
          return
        }
        sendJson(res, 404, { ok: false, error: 'unknown endpoint' })
        return
      }

      res.setHeader('allow', 'GET, POST')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (err) {
      if (res.headersSent) {
        try { res.end() } catch {}
        return
      }
      if (err instanceof BusError) {
        sendJson(res, 400, { ok: false, error: err.message })
        return
      }
      if (err && err.httpStatus) {
        sendJson(res, err.httpStatus, { ok: false, error: err.message })
        return
      }
      log('internal error:', err && err.stack ? err.stack : String(err))
      sendJson(res, 500, { ok: false, error: 'internal error' })
    }
  }

  const server = createServer((req, res) => { void handle(req, res) })
  server.requestTimeout = 20000
  server.headersTimeout = 15000
  server.keepAliveTimeout = 5000
  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n') } catch {}
  })
  return server
}

/** Probe a port for a running bus (ours or the legacy Python bridge). */
export async function probeBus(port, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    const data = await res.json()
    if (data && data.ok === true && typeof data.messages === 'number' && typeof data.tasks === 'number') return data
    return null
  } catch {
    return null
  }
}

export { TASK_STATUSES }
