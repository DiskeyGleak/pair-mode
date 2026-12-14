import test from 'node:test'
import assert from 'node:assert/strict'

let registration
globalThis.window = { __ModuleLoader__: { load(token) { registration = token } } }
await import(new URL('../client.js', import.meta.url).href)
delete globalThis.window

const noop = () => {}
const react = {
  createElement: () => undefined,
  useEffect: noop, useRef: noop, useState: noop, useCallback: noop, useId: () => 'test',
}
const plugin = registration.factory(specifier => {
  if (specifier === 'react') return react
  throw new Error(`unexpected client dependency: ${specifier}`)
})
const { createSnapshotSync } = plugin.__test

test('client plugin still registers its slots and test seam', () => {
  assert.equal(registration.id, '@local/dsh-pair-mode')
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof createSnapshotSync, 'function')
})

test('a read started before a save cannot overwrite the saved snapshot after verification fails', async () => {
  const reads = []
  const load = signal => new Promise((resolve, reject) => {
    reads.push({ resolve, reject, signal })
  })
  let view = {}
  const set = updater => { view = typeof updater === 'function' ? updater(view) : updater }
  const sync = createSnapshotSync({ load, set })

  const started = sync.refresh()
  assert.equal(reads.length, 1)

  const saved = { config: { maxParallel: 2 }, prompts: {}, revision: 1 }
  sync.apply(saved)
  assert.equal(reads[0].signal.aborted, true, 'the older read is invalidated')
  assert.deepEqual(view.data, saved)

  const verification = sync.refresh(true)
  reads[0].resolve({ config: { maxParallel: 8 }, prompts: {}, revision: 0 })
  assert.equal(await started, true)
  await Promise.resolve()
  assert.equal(reads.length, 2, 'verification read starts after the stale one settles')

  reads[1].reject(new Error('verification failed'))
  assert.equal(await verification, false)
  assert.deepEqual(view.data, saved, 'the saved revision and values stay visible')
  assert.equal(view.data.revision, 1)
  assert.match(view.error.message, /verification failed/)
  assert.equal(sync.epoch, 1)
  sync.close()
})

test('a refresh with no interleaved save still applies its response', async () => {
  const reads = []
  const load = signal => new Promise((resolve) => { reads.push({ resolve, signal }) })
  let view = {}
  const sync = createSnapshotSync({ load, set: updater => { view = typeof updater === 'function' ? updater(view) : updater } })
  const refresh = sync.refresh()
  reads[0].resolve({ config: {}, prompts: {}, revision: 7 })
  assert.equal(await refresh, true)
  assert.equal(view.data.revision, 7)
  sync.close()
})
