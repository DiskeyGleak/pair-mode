import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaults, assertRoute, nativeRoute, sameRoute, readConfig, fileKey, claimFiles, admit, summary, taskKey } from '../policy.js'

function mock({ providers = [defaults.cheap.provider, 'alternate'], models = [defaults.cheap.model, 'alternative'], efforts = ['max', 'low'], resolve = value => value } = {}) {
  const calls = []
  return { calls, llm: {
    listProviders() { calls.push(['providers']); return providers.map(id => ({ id })) },
    async listModels(provider) { calls.push(['models', provider]); return models.map(id => ({ id })) },
    async resolveModelInfo(provider, model) { calls.push(['info', provider, model]); return efforts ? { reasoning: { efforts: efforts.map(id => ({ id })) } } : {} },
    async resolveCallConfig(route) { calls.push(['call', route]); return resolve(route) },
  } }
}

test('exact defaults; native routing round trip; neither role is inferred', () => {
  assert.deepEqual(defaults, {
    smart: { provider: 'chatgpt-siwc', model: 'gpt-6.2-sol', effort: 'max' },
    cheap: { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'max' },
    maxParallel: 3, maxDelegations: 8, maxFixRounds: 2, smartAppend: '', cheapAppend: '',
  })
  for (const route of [defaults.smart, defaults.cheap]) {
    assert.deepEqual(nativeRoute(route), { provider: route.provider, model: route.model, reasoningEffort: 'max' })
    assert.equal(sameRoute(route, nativeRoute(route)), true)
    assert.equal(sameRoute(route, { ...nativeRoute(route), reasoningEffort: 'high' }), false)
  }
})

test('route rejection stops at missing provider, model, or effort, even with alternatives', async () => {
  for (const [options, match, stages] of [
    [{ providers: ['alternate'] }, /not registered/, ['providers']],
    [{ models: ['deepseek-v4-flash'] }, /not advertised/, ['providers', 'models']],
    [{ efforts: ['high', 'low'] }, /not offered/, ['providers', 'models', 'info']],
  ]) {
    const { llm, calls } = mock(options)
    await assert.rejects(assertRoute(llm, defaults.cheap), match)
    assert.deepEqual(calls.map(x => x[0]), stages)
  }
})

test('resolve the exact controls and reject resolution drift or hidden defaults', async () => {
  const { llm, calls } = mock()
  await assertRoute(llm, defaults.cheap)
  assert.deepEqual(calls.at(-1), ['call', nativeRoute(defaults.cheap)])
  const drift = mock({ resolve: route => ({ ...route, reasoningEffort: 'low' }) })
  await assert.rejects(assertRoute(drift.llm, defaults.cheap), /changed .+ effort/)
  const empty = { ...defaults.cheap, effort: '' }
  await assert.rejects(assertRoute(llm, empty), /not offered/)
  await assertRoute(mock({ efforts: null }).llm, empty)
  await assert.rejects(assertRoute(llm, defaults.cheap, AbortSignal.abort()), { name: 'AbortError' })
})

test('config checks append budgets and integer bounds; unrelated keys are dropped', () => {
  assert.deepEqual(readConfig({ ...defaults, unused: 'ignored', cheap: { ...defaults.cheap, apiKey: 'ignored' } }), defaults)
  assert.equal(readConfig({ ...defaults, cheapAppend: 'x'.repeat(400) }).cheapAppend.length, 400)
  for (const patch of [{ smartAppend: 'x'.repeat(401) }, { maxParallel: 0 }, { maxDelegations: 65 }, { maxFixRounds: 11 }, { maxFixRounds: 1.5 }])
    assert.throws(() => readConfig({ ...defaults, ...patch }))
  assert.equal(taskKey('stable-work-22'), 'stable-work-22')
  assert.throws(() => taskKey('Renamed Work!'), /stable/)
})

const run = status => ({ status })
const task = (id, title, files, status, statuses = [status]) => ({ id, title, files, status, runs: statuses.map(run) })

test('three disjoint workers; overlapping claim blocks and slot releases on settle', () => {
  const view = { enabled: true, tasks: [task('a', 'first', ['a'], 'starting'), task('b', 'second', ['b'], 'running')] }
  assert.throws(() => admit(view, defaults, 'different', ['a']), /Overlapping files: wait for a/)
  admit(view, defaults, 'third', ['c'])
  view.tasks.push(task('c', 'third', ['c'], 'running'))
  assert.throws(() => admit(view, defaults, 'fourth', ['d']), /Parallel limit 3/)
  view.tasks[0].status = 'interrupted'
  admit(view, defaults, 'fourth', ['a'])
  assert.throws(() => admit({ ...view, enabled: false }, defaults, 'fourth', ['d']), /is off/)
  admit({ enabled: true, tasks: [] }, defaults, 'first', ['a'])
})

test('a claim owned by another root session is never admitted', () => {
  const mine = { enabled: true, tasks: [] }
  const other = { enabled: true, tasks: [task('x', 'other-work', ['shared'], 'running')] }
  assert.throws(() => admit(mine, defaults, 'mine', ['shared'], undefined, [other]), /another Pair session/)
  admit(mine, defaults, 'mine', ['mine'], undefined, [other])
  other.tasks[0].status = 'settled'
  admit(mine, defaults, 'mine', ['shared'], undefined, [other])
})

test('stable task key counts starts, failed starts and fixes; fix cap is per worker', () => {
  const first = task('a', 'persisted-key', ['a'], 'settled', ['settled', 'failed', 'settled'])
  const view = { enabled: true, tasks: [first, ...Array.from({ length: 4 }, (_, i) => task(`x${i}`, 'persisted-key', ['a'], 'failed'))] }
  assert.throws(() => admit(view, defaults, 'persisted-key', ['a'], first), /Fix-round limit 2/)
  admit(view, defaults, 'persisted-key', ['a'])
  view.tasks.push(task('last', 'persisted-key', ['a'], 'interrupted'))
  assert.throws(() => admit(view, defaults, 'persisted-key', ['a']), /Delegation limit 8/)
  admit(view, defaults, 'unrelated-item', ['a'])
  assert.deepEqual(summary(view.tasks), { delegations: 8, failures: 6, fixRounds: 2 })
})

test('path claims distinguish siblings; reject escaping paths, directories, links and duplicates', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'pair-claims-'))
  const junctions = []
  // Windows junctions must be removed as links before the fixture root is
  // deleted recursively; deleting the root first can fail or traverse outside it.
  t.after(async () => {
    for (const junction of junctions) await rm(junction, { recursive: true, force: true })
    await rm(temp, { recursive: true, force: true })
  })
  const cwd = join(temp, 'workspace'), outside = join(temp, 'other')
  await mkdir(cwd); await mkdir(outside)
  await mkdir(join(cwd, 'src')); await writeFile(join(cwd, 'src', 'a.js'), 'x')
  assert.equal(fileKey(cwd, 'src/a.js'), fileKey(cwd, join(cwd, 'src', 'a.js')))
  assert.notEqual(fileKey(cwd, 'src/a.js'), fileKey(cwd, 'src/new.js'))
  for (const candidate of ['../other/thing', '.', 'src', 'src/*.js', join(outside, 'file')]) assert.throws(() => fileKey(cwd, candidate))
  assert.throws(() => claimFiles(cwd, ['src/a.js', './src/a.js']), /unique/)
  if (process.platform === 'win32') {
    assert.equal(fileKey(cwd, 'SRC/A.JS'), fileKey(cwd, 'src/a.js'))
    assert.throws(() => fileKey(cwd, 'src/a.js:stream'), /alternate stream/)
  }
  await link(join(cwd, 'src', 'a.js'), join(cwd, 'alias.js'))
  assert.throws(() => fileKey(cwd, 'alias.js'), /non-hardlinked/)
  await symlink(outside, join(cwd, 'junction'), process.platform === 'win32' ? 'junction' : 'dir')
  junctions.push(join(cwd, 'junction'))
  assert.throws(() => fileKey(cwd, 'junction/new.js'), /outside/)
})
