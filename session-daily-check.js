export const localCheckDay = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')

export function scheduleDailyCheck({ check, onError = () => {}, now = () => new Date(), schedule = setTimeout, cancel = clearTimeout }) {
  const controller = new AbortController()
  let timer
  const checkedDays = new Set()
  const tick = () => {
    if (controller.signal.aborted) return
    const sampled = now()
    const day = localCheckDay(sampled)
    const next = new Date(sampled.getFullYear(), sampled.getMonth(), sampled.getDate() + 1)
    timer = schedule(tick, next.getTime() - sampled.getTime())
    timer?.unref?.()
    if (checkedDays.has(day)) return
    checkedDays.add(day)
    const checkedAt = sampled.toISOString()
    Promise.resolve().then(() => {
      if (!controller.signal.aborted) return check({ day, checkedAt, signal: controller.signal })
    }).catch(error => { if (!controller.signal.aborted) onError(error) })
  }
  tick()
  return () => {
    controller.abort()
    cancel(timer)
  }
}
