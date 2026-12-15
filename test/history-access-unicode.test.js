import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccess } from './history-access-probe.js'

test('prototype retires and regenerates a paged non-ASCII long line exactly', () => {
  const text = '首行\n' + '汉字'.repeat(1024) + '\n终行\n'
  const access = createAccess({ session: 'one', budget: 31, observations: [{ id: 'a', name: 'report', text }] })
  let offset = 0, result = ''
  while (offset !== null) { const page = access.read('a', offset, 31); result += page.text; offset = page.next }
  assert.equal(result, text)
  assert(access.displayed().length > 1)
  access.retire()
  assert.deepEqual(access.displayed(), [])
  assert.equal(access.read('a', 0, 31).text, text.slice(0, 31))
})
