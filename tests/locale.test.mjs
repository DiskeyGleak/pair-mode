import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('embedded client dictionaries match the shipped locale files', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const block = source.match(/\/\* locale:start \*\/([\s\S]*?)\/\* locale:end \*\//)
  assert.ok(block, 'client locale block is present')
  const embedded = JSON.parse(block[1])
  for (const language of ['en', 'ru']) {
    const shipped = JSON.parse(await readFile(new URL(`../locale/${language}.json`, import.meta.url), 'utf8'))
    const { meta, ...strings } = shipped
    assert.ok(meta?.title && meta?.description, `${language} meta is present`)
    assert.deepEqual(embedded[language], strings, `${language} client and locale strings agree`)
  }
})
