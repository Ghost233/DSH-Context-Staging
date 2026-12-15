import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccess } from './history-access-probe.js'

test('controlled access keeps observations distinct and reassembles bounded parallel pages', async () => {
  const access = createAccess({ session: 'one', budget: 7, observations: [
    { id: 'a', name: 'report', text: 'abc\ndefghijklmnop\n' },
    { id: 'b', name: 'report', text: 'xyz\n' },
    { id: 'missing', name: 'unavailable' },
  ] })
  assert.deepEqual(access.find('report'), ['a', 'b'])
  assert.deepEqual(access.find('unknown'), [])
  const firstPage = access.list(0, 2)
  assert.deepEqual(firstPage, { entries: [
    { id: 'a', name: 'report', status: 'available' },
    { id: 'b', name: 'report', status: 'available' },
  ], next: 2 })
  assert.deepEqual(access.list(firstPage.next, 2), {
    entries: [{ id: 'missing', name: 'unavailable', status: 'missing' }], next: null,
  })
  assert.equal(access.read('missing', 0, 1).status, 'missing')
  assert.equal(access.search('missing', 'x').status, 'missing')
  assert.equal(access.search('b', 'absent').status, 'zero-hits')
  assert.throws(() => access.read('a', 0, 1, 'other'), /unauthorized/)
  assert.throws(() => access.read('../a', 0, 1), /unknown/)
  const first = access.parallel([{ id: 'a', offset: 0 }, { id: 'b', offset: 0 }])
  assert.equal(first.reduce((n, page) => n + page.text.length, 0), 7)
  assert(first.every(page => page.text.length > 0))
  let reconstructed = first[0].text, offset = first[0].next
  while (offset !== null) { const page = access.read('a', offset, 4); reconstructed += page.text; offset = page.next }
  assert.equal(reconstructed, 'abc\ndefghijklmnop\n')
})
