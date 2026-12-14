import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootId, emptySession, openStore, serial } from '../store.js'
import { defaults } from '../policy.js'

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), 'pair-state-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('clean profile is default-off; serialized atomic mutations survive reopen and preserve other profile data', async t => {
  const home = await temporary(t)
  const unrelated = join(home, 'cordis.patch.yml')
  await writeFile(unrelated, 'fixture untouched')
  const store = await openStore(home)
  assert.deepEqual(store.state.config, defaults)
  assert.equal(store.state.revision, 0)
  assert.equal(store.session('alpha'), undefined)
  await Promise.all([
    store.change(draft => { draft.sessions.alpha = { ...emptySession(), enabled: true } }),
    store.change(draft => { draft.sessions.beta = emptySession(); draft.config.maxParallel = 4; draft.revision++ }),
  ])
  const reopened = await openStore(home)
  assert.equal(reopened.session('alpha').enabled, true)
  assert.equal(reopened.session('beta').enabled, false)
  assert.equal(reopened.state.config.maxParallel, 4)
  assert.equal(reopened.state.revision, 1)
  assert.equal(await readFile(unrelated, 'utf8'), 'fixture untouched')
  assert.deepEqual(await readdir(join(home, 'pair-mode')), ['state-v1.json'])
})

test('failed file serialization and transaction failure preserve last committed state', async t => {
  const home = await temporary(t)
  const store = await openStore(home)
  await store.change(draft => { draft.config.maxParallel = 2 })
  const file = join(home, 'pair-mode', 'state-v1.json')
  const before = await readFile(file, 'utf8')
  await assert.rejects(store.change(draft => { draft.config.maxParallel = 3; draft.nonJson = 12n }), /BigInt/)
  await assert.rejects(store.change(draft => { draft.config.maxParallel = 4; throw Error('rejected mutation') }), /rejected mutation/)
  assert.equal(await readFile(file, 'utf8'), before)
  assert.equal(store.state.config.maxParallel, 2)
  assert.deepEqual(await readdir(join(home, 'pair-mode')), ['state-v1.json'])
  await store.change(draft => { draft.config.maxParallel = 3 })
  assert.equal((await openStore(home)).state.config.maxParallel, 3)
})

test('restart preserves enable and attempt history; old active attempt becomes interrupted', async t => {
  const home = await temporary(t)
  const store = await openStore(home)
  await store.change(draft => { draft.sessions.alpha = { enabled: true, tasks: [
    { files: ['new.js'], status: 'running', runs: [{ boot: 'previous-runtime', status: 'running', startedAt: 1 }] },
    { files: ['closed.js'], status: 'settled', runs: [{ boot: bootId, status: 'settled' }] },
  ] } })
  const fresh = await openStore(home)
  assert.equal(fresh.session('alpha').enabled, true)
  const [active, completed] = fresh.session('alpha').tasks
  assert.equal(active.status, 'interrupted')
  assert.equal(active.runs[0].status, 'interrupted')
  assert.ok(active.runs[0].endedAt >= 1)
  assert.equal(completed.status, 'settled')
})

test('state corruption is not replaced with defaults', async t => {
  const home = await temporary(t)
  await mkdir(join(home, 'pair-mode'))
  const file = join(home, 'pair-mode', 'state-v1.json')
  await writeFile(file, '{broken fixture')
  await assert.rejects(openStore(home), /no defaults were substituted/)
  assert.equal(await readFile(file, 'utf8'), '{broken fixture')
})

test('serial queue continues after a rejected operation without overlapping execution', async () => {
  const log = [], pending = Promise.withResolvers(), queue = serial()
  const a = queue(async () => { log.push('a start'); await pending.promise; log.push('a end'); throw Error('fixture') })
  const b = queue(() => log.push('b'))
  await Promise.resolve()
  assert.deepEqual(log, ['a start'])
  pending.resolve()
  await assert.rejects(a, /fixture/)
  await b
  assert.deepEqual(log, ['a start', 'a end', 'b'])
})

test('a newer store generation fences the old instance from committing', async t => {
  const home = await temporary(t)
  const old = await openStore(home)
  await old.change(draft => { draft.config.maxParallel = 2; draft.revision++ })
  const current = await openStore(home)
  await current.change(draft => { draft.config.maxParallel = 5; draft.revision++ })
  await assert.rejects(old.change(draft => { draft.config.maxParallel = 8; draft.revision++ }), { code: 'PAIR_STORE_STALE' })
  old.dispose()
  assert.equal(current.state.config.maxParallel, 5)
  const reopened = await openStore(home)
  assert.equal(reopened.state.config.maxParallel, 5)
  assert.equal(reopened.state.revision, 2)
  current.dispose(); reopened.dispose()
  await assert.rejects(current.change(draft => { draft.config.maxParallel = 9 }), { code: 'PAIR_STORE_STALE' })
})
