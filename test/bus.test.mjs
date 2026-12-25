import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { TeamBus, BusError } from '../lib/store.js'
import { createBrokerServer, probeBus } from '../lib/broker.js'

function newBus(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'team-bus-'))
  return new TeamBus({ dataFile: join(dir, 'bus.json'), ...opts })
}

test('messages, cursors and unread', () => {
  const bus = newBus({ agents: ['lead', 'chief'] })
  const a = bus.send('lead', 'chief', 'hello')
  const b = bus.send('chief', 'lead', 'hi back')
  assert.equal(a.id, 1)
  assert.equal(b.id, 2)
  assert.deepEqual(bus.listMessages('chief', 0, 50).map((m) => m.id), [1])
  assert.equal(bus.unread('chief', 50).messages.length, 1)
  assert.equal(bus.setCursor('chief', 1).cursor, 1)
  assert.equal(bus.unread('chief', 50).messages.length, 0)
  assert.equal(bus.setCursor('chief', 0).cursor, 1, 'cursor never moves backwards')
  assert.equal(bus.setCursor('chief', 999).cursor, 2, 'cursor clamps to the latest message')
  assert.throws(() => bus.send('lead', 'zi9', 'x'), BusError)
  assert.throws(() => bus.send('lead', 'lead', 'x'), /from and to must differ/)
  assert.throws(() => bus.send('lead', 'chief', '  '), /text is required/)
  const bus2 = new TeamBus({ dataFile: bus.dataFile })
  assert.equal(bus2.state.messages.length, 2)
  assert.equal(bus2.state.cursors.chief, 2)
})

test('agent register is a PATCH and counts tasks', () => {
  const bus = newBus()
  bus.registerAgent('zi1', { role: 'solver', meta: 'first' })
  bus.registerAgent('zi1', { status: 'working' })
  const agent = bus.listAgents().agents.find((a) => a.name === 'zi1')
  assert.equal(agent.role, 'solver')
  assert.equal(agent.meta, 'first')
  assert.equal(agent.status, 'working')
  bus.createTask({ from: 'lead', assignee: 'zi1', title: 't' })
  const again = bus.listAgents().agents.find((a) => a.name === 'zi1')
  assert.equal(again.tasks.pending, 1)
  assert.throws(() => bus.registerAgent('bad name'), BusError)
})

test('task lifecycle: claim, update, terminal freeze', () => {
  const bus = newBus({ agents: ['lead', 'chief', 'zi1', 'zi2'], admins: ['lead', 'chief'] })
  const { id } = bus.createTask({ from: 'lead', assignee: 'zi1', title: '1+1', body: 'compute' })
  assert.equal(bus.getTask(id).status, 'pending')
  assert.equal(bus.claimTask({ id, by: 'zi1' }).task.status, 'claimed')
  assert.throws(() => bus.claimTask({ id, by: 'zi2' }), /assigned to zi1/)
  assert.throws(() => bus.updateTask({ id, by: 'zi2', result: 'x' }), /only the task creator/)
  const done = bus.updateTask({ id, by: 'zi1', status: 'done', result: '2' })
  assert.equal(done.task.status, 'done')
  assert.equal(done.task.result, '2')
  assert.throws(() => bus.updateTask({ id, by: 'lead', result: 'changed' }), /closed/)
  assert.throws(() => bus.updateTask({ id, by: 'lead', status: 'claimed' }), /closed/)
  assert.throws(() => bus.updateTask({ id, by: 'lead', assignee: 'zi2' }), /closed/)
  assert.equal(bus.updateTask({ id, by: 'lead', status: 'done', result: '2' }).task.result, '2')
})

test('reassign, permissions and reopened failed task', () => {
  const bus = newBus({ agents: ['lead', 'chief', 'zi1', 'zi2'], admins: ['chief'] })
  const { id } = bus.createTask({ from: 'lead', assignee: 'zi1', title: 't' })
  assert.throws(() => bus.updateTask({ id, by: 'zi1', assignee: 'zi2' }), /creator or an admin/)
  const r = bus.updateTask({ id, by: 'lead', assignee: 'zi2' })
  assert.equal(r.task.assignee, 'zi2')
  assert.equal(r.task.status, 'claimed')
  assert.equal(bus.updateTask({ id, by: 'zi2', status: 'failed', result: 'oops' }).task.status, 'failed')
  assert.equal(bus.updateTask({ id, by: 'chief', status: 'claimed' }).task.status, 'claimed')
  assert.equal(bus.updateTask({ id, by: 'lead', result: 'note' }).task.result, 'note')
  assert.throws(() => bus.updateTask({ id, by: 'lead', status: 'nope' }), /status must be one of/)
  assert.throws(() => bus.updateTask({ id, by: 'lead', result: 42 }), /result must be a string/)
  assert.throws(() => bus.claimTask({ id, by: 'zi1' }), /assigned to zi2/)
  assert.throws(() => bus.claimTask({ id: 99, by: 'zi1' }), /no such task/)
})

test('input limits and corrupt data files', () => {
  const bus = newBus()
  assert.throws(() => bus.createTask({ from: 'a', assignee: 'b', title: 'x'.repeat(201) }), /title must be <= 200/)
  assert.throws(() => bus.send('a', 'b', 'x'.repeat(20001)), /text must be <= 20000/)
  assert.throws(() => bus.listMessages(undefined, -1, 10), BusError)
  assert.throws(() => bus.listMessages(undefined, 0, 201), BusError)
  assert.throws(() => bus.getTask(0), BusError)
  assert.throws(() => bus.registerAgent('a', { role: 'r'.repeat(101) }), /role must be <= 100/)
  const dir = mkdtempSync(join(tmpdir(), 'team-bus-bad-'))
  const bad = join(dir, 'bus.json')
  writeFileSync(bad, '{ not json')
  assert.throws(() => new TeamBus({ dataFile: bad }), /not valid JSON/)
  assert.equal(readFileSync(bad, 'utf8'), '{ not json', 'corrupt data file is left untouched')
})

async function raw(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function withServer(fn, opts = {}) {
  const bus = newBus(opts)
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const server = createBrokerServer({ bus, port, version: 'test', log: () => {} })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  try {
    return await fn({ bus, port, server })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('HTTP API: happy path', async () => {
  await withServer(async ({ port }) => {
    const base = `http://127.0.0.1:${port}`
    const health = await (await fetch(base + '/health')).json()
    assert.equal(health.ok, true)
    assert.equal(health.service, 'dsh-team-bus')
    assert.equal(health.messages, 0)
    const sent = await (await fetch(base + '/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'lead', to: 'chief', text: 'hello' }),
    })).json()
    assert.equal(sent.ok, true)
    assert.equal(sent.id, 1)
    const unread = await (await fetch(base + '/unread?for=chief')).json()
    assert.equal(unread.messages.length, 1)
    assert.equal(unread.messages[0].text, 'hello')
    const acked = await (await fetch(base + '/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ for: 'chief' }),
    })).json()
    assert.equal(acked.cursor, 1)
    const created = await (await fetch(base + '/task/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'lead', assignee: 'zi1', title: '1+1', body: 'compute' }),
    })).json()
    assert.equal(created.ok, true)
    assert.equal(created.task.status, 'pending')
    const claimed = await (await fetch(base + '/task/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: created.id, by: 'zi1' }),
    })).json()
    assert.equal(claimed.task.status, 'claimed')
    const done = await (await fetch(base + '/task/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: created.id, by: 'zi1', status: 'done', result: '2' }),
    })).json()
    assert.equal(done.task.status, 'done')
    const tasks = await (await fetch(base + '/tasks?assignee=zi1&status=done')).json()
    assert.equal(tasks.tasks.length, 1)
    const one = await (await fetch(base + '/task?id=' + created.id)).json()
    assert.equal(one.task.result, '2')
    const missing = await raw(port, { path: '/task?id=999' })
    assert.equal(missing.status, 404)
    const registered = await (await fetch(base + '/agent/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'zi1', role: 'solver' }),
    })).json()
    assert.equal(registered.agent.role, 'solver')
    const agents = await (await fetch(base + '/agents')).json()
    assert.equal(agents.agents.length, 1)
    assert.equal((await probeBus(port)).service, 'dsh-team-bus')
  })
})

test('HTTP API: rejections', async () => {
  await withServer(async ({ port, bus }) => {
    const base = `http://127.0.0.1:${port}`
    const post = (path, body, headers = { 'content-type': 'application/json' }) => raw(port, { method: 'POST', path, headers, body: JSON.stringify(body) })
    let r = await post('/send', { from: 'lead', to: 'chief', text: 'hi' }, { 'content-type': 'text/plain' })
    assert.equal(r.status, 415)
    r = await post('/send', { from: 'lead', to: 'chief', text: 'hi' }, { 'content-type': 'application/json', host: 'evil.example' })
    assert.equal(r.status, 403)
    r = await raw(port, { method: 'POST', path: '/send', headers: { 'content-type': 'application/json' }, body: 'not json' })
    assert.equal(r.status, 400)
    r = await raw(port, { method: 'PUT', path: '/health' })
    assert.equal(r.status, 405)
    r = await raw(port, { path: '/nope' })
    assert.equal(r.status, 404)
    r = await raw(port, { path: '/messages?limit=0' })
    assert.equal(r.status, 400)
    r = await raw(port, { path: '/unread' })
    assert.equal(r.status, 400)
    const id = bus.createTask({ from: 'lead', assignee: 'zi1', title: 't' }).id
    bus.updateTask({ id, by: 'zi1', status: 'done', result: 'ok' })
    r = await post('/task/update', { id, by: 'lead', result: 'tamper' })
    assert.equal(r.status, 400)
    assert.match(r.text, /closed/)
    r = await post('/task/update', { id, by: 'lead', status: 42 })
    assert.equal(r.status, 400)
    r = await post('/task/claim', { id, by: 'lead' })
    assert.equal(r.status, 400)
    // oversized body
    const big = JSON.stringify({ from: 'lead', to: 'chief', text: 'x'.repeat(70000) })
    r = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/send', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(big) } }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', (err) => { if (err.code === 'EPIPE' || err.code === 'ECONNRESET') return; reject(err) })
      req.end(big)
    })
    assert.equal(r.status, 413)
  })
})

test('server refuses a second listener on the same port', async () => {
  await withServer(async ({ port, bus }) => {
    const second = createBrokerServer({ bus, port, version: 'test', log: () => {} })
    const code = await new Promise((resolve) => {
      second.once('error', (err) => resolve(err.code))
      second.listen(port, '127.0.0.1', () => resolve('listening'))
    })
    assert.equal(code, 'EADDRINUSE')
  })
})
