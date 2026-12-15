import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scheduleDailyCheck } from '../session-daily-check.js'

test('启动时异步核查当前自然日', async () => {
  const calls = []
  const stop = scheduleDailyCheck({
    check: value => calls.push(value),
    now: () => new Date(2026, 0, 1, 23, 59),
    schedule: () => ({ unref() {} }),
    cancel: () => {},
  })
  assert.equal(calls.length, 0)
  await Promise.resolve()
  assert.equal(calls[0].day, '2026-01-01')
  assert.equal(calls[0].checkedAt, new Date(2026, 0, 1, 23, 59).toISOString())
  stop()
})

test('跨日只检查当前日期，时钟回拨不重复慢任务', async () => {
  let current = new Date(2026, 0, 1, 23, 59)
  let callback
  const delays = []
  const calls = []
  let unrefs = 0
  const stop = scheduleDailyCheck({
    check: value => { calls.push(value.day); return new Promise(() => {}) },
    now: () => current,
    schedule: (fn, delay) => { callback = fn; delays.push(delay); return { unref() { unrefs++ } } },
    cancel: () => {},
  })
  await Promise.resolve()
  assert.equal(delays[0], 60_000)
  current = new Date(2026, 0, 4, 0, 1)
  callback()
  await Promise.resolve()
  assert.deepEqual(calls, ['2026-01-01', '2026-01-04'])
  current = new Date(2026, 0, 1, 23, 59)
  callback()
  await Promise.resolve()
  assert.deepEqual(calls, ['2026-01-01', '2026-01-04'])
  assert.equal(unrefs, 3)
  stop()
})

test('取消会中止信号并清除定时器', async () => {
  let callback
  let handle
  let cleared
  let signal
  const stop = scheduleDailyCheck({
    check: value => { signal = value.signal },
    now: () => new Date(2026, 0, 1),
    schedule: fn => { callback = fn; return (handle = { unref() {} }) },
    cancel: value => { cleared = value },
  })
  await Promise.resolve()
  stop()
  assert.equal(signal.aborted, true)
  assert.equal(cleared, handle)
  callback()
})

test('自然日边界使用宿主本地时区', () => {
  const localMidnight = new Date(2026, 2, 8)
  const nextMidnight = new Date(2026, 2, 9)
  let delay
  const stop = scheduleDailyCheck({
    check() {},
    now: () => localMidnight,
    schedule(_tick, wait) { delay = wait },
    cancel() {},
  })
  assert.equal(delay, nextMidnight - localMidnight)
  if (process.env.TZ === 'America/New_York') assert.equal(delay, 23 * 60 * 60 * 1000)
  stop()
})

test('相邻自然日间隔不足一天仍分别检查，并报告错误', async () => {
  let current = new Date(2026, 0, 1, 23, 59)
  let callback
  const calls = []
  const errors = []
  const failure = new Error('check failed')
  const stop = scheduleDailyCheck({
    check: ({ day }) => { calls.push(day); if (calls.length === 1) throw failure },
    onError: error => errors.push(error),
    now: () => current,
    schedule: fn => { callback = fn; return { unref() {} } },
    cancel: () => {},
  })
  await new Promise(resolve => setImmediate(resolve))
  current = new Date(2026, 0, 2, 0, 0)
  callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['2026-01-01', '2026-01-02'])
  assert.deepEqual(errors, [failure])
  stop()
})
