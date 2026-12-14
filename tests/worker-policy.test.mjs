import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../host.js'

test('worker restrictions are owned by the plugin and released on unload', () => {
  const handlers = new Map()
  let cleanup
  const local = {
    on(name, fn) { handlers.set(name, fn) },
    tools: { guard() {} },
    effect(fn) { cleanup = fn() },
  }
  apply({ inject: (_deps, fn) => fn(local) }, { workerToolPolicy: true })
  let released = 0
  const restricted = []
  const worker = {
    session: { header: { agentPreset: 'pair-worker' } },
    ctx: {
      get() {},
      tools: { restrict(options) { restricted.push(options); return () => { released++ } } },
      effect(fn) { const off = fn(); return () => off?.() },
    },
  }
  handlers.get('agent/created')({ agent: worker })
  assert.deepEqual(restricted, [{ allow: ['read', 'edit', 'write', 'glob', 'grep'] }])
  handlers.get('agent/created')({ agent: { session: { header: { agentPreset: 'standard' } }, ctx: worker.ctx } })
  assert.equal(restricted.length, 1)
  cleanup()
  assert.equal(released, 1)
})
