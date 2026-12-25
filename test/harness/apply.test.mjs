import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { apply, Config } from '../../index.js'

function fakeCtx() {
  const tools = new Map()
  let dispose = null
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    effect(fn) { dispose = fn() },
  }
  return { ctx, tools, dispose: () => { if (dispose) dispose() } }
}

async function freePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

const EXPECTED_TOOLS = [
  'bridge_send', 'bridge_inbox', 'bridge_unread', 'bridge_ack', 'bridge_agents',
  'bridge_agent_register', 'bridge_task_create', 'bridge_task_list',
  'bridge_task_claim', 'bridge_task_update',
]

test('plugin exposes Config and registers all ten tools', async () => {
  assert.ok(Config, 'Config is exported')
  const port = await freePort()
  const dataFile = join(mkdtempSync(join(tmpdir(), 'team-bus-apply-')), 'bus.json')
  const a = fakeCtx()
  apply(a.ctx, { port, dataFile, agents: ['lead', 'chief', 'zi1', 'zi2'], admins: ['lead', 'chief'] })
  assert.deepEqual([...a.tools.keys()].sort(), [...EXPECTED_TOOLS].sort())
  for (const [name, tool] of a.tools) {
    assert.equal(typeof tool.execute, 'function', name + ' has execute')
    assert.ok(tool.output && tool.output.schema && tool.output.schema.additionalProperties === true, name + ' output schema')
  }

  const call = (name, args) => a.tools.get(name).execute(args)

  const reg = await call('bridge_agent_register', { name: 'zi1', role: 'solver', status: 'idle' })
  assert.equal(reg.agent.role, 'solver')

  const created = await call('bridge_task_create', { from: 'lead', assignee: 'zi1', title: '1+1', body: 'compute' })
  assert.equal(created.task.status, 'pending')
  const claimed = await call('bridge_task_claim', { id: created.id, by: 'zi1' })
  assert.equal(claimed.task.status, 'claimed')
  const done = await call('bridge_task_update', { id: created.id, by: 'zi1', status: 'done', result: '2' })
  assert.equal(done.task.status, 'done')
  await assert.rejects(() => call('bridge_task_update', { id: created.id, by: 'lead', result: 'changed' }), /HTTP 400.*closed/)

  const sent = await call('bridge_send', { from: 'zi1', to: 'lead', text: 'done: 2' })
  assert.equal(sent.ok, true)
  const unread = await call('bridge_unread', { agent: 'lead' })
  assert.equal(unread.messages.length, 1)
  assert.equal(unread.messages[0].text, 'done: 2')
  const acked = await call('bridge_ack', { agent: 'lead' })
  assert.equal(acked.cursor, 1)
  const inbox = await call('bridge_inbox', { agent: 'lead', after: 0, limit: 10 })
  assert.equal(inbox.messages.length, 1)
  const tasks = await call('bridge_task_list', { status: 'done', limit: 10 })
  assert.equal(tasks.tasks.length, 1)
  const agents = await call('bridge_agents', {})
  assert.equal(agents.agents.length, 1)
  await assert.rejects(() => call('bridge_send', { from: 'zi9', to: 'lead', text: 'x' }), /HTTP 400/)

  // A second activation on the same port shares the running instance.
  const b = fakeCtx()
  apply(b.ctx, { port, dataFile: join(tmpdir(), 'team-bus-second.json'), agents: ['lead', 'chief', 'zi1'], admins: [] })
  const seenBySecond = await b.tools.get('bridge_agents').execute({})
  assert.equal(seenBySecond.agents.length, 1)
  const seenByFirst = await a.tools.get('bridge_task_list').execute({})
  assert.equal(seenByFirst.tasks.length, 1)

  a.dispose()
  b.dispose()
  await assert.rejects(() => call('bridge_agents', {}), /unreachable/)
})

test('plugin rejects invalid configuration', () => {
  const a = fakeCtx()
  assert.throws(() => apply(a.ctx, { port: 0 }), /port must be an integer/)
  assert.throws(() => apply(a.ctx, { agents: ['bad name'] }), /invalid agent name/)
})
