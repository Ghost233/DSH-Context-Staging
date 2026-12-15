// Disposable, single-process recovery probe; not production storage or a cross-process lock.
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const digest = text => createHash('sha256').update(text).digest('hex')
const queues = new Map()
export class Host {
  constructor(session, observation, display) {
    this.session = session
    this.observation = observation
    this.display = display
    this.original = display
    this.events = []
  }
  replace(session, observation, hash, operation) {
    if (this.session !== session || this.observation !== observation || digest(this.display) !== hash || !this.events || this.events.length !== 0) throw new Error('surface conflict')
    this.display = `[saved ${observation}]`
    this.events.push({ session, observation, hash, operation })
  }
  outcome(record) {
    if (this.session !== record.session || this.observation !== record.observation || !this.events) return 'unknown'
    if (this.events.length === 1 && this.events[0].session === record.session && this.events[0].observation === record.observation && this.events[0].hash === record.hash && record.operation && this.events[0].operation === record.operation && this.display === `[saved ${record.observation}]`) return 'committed'
    if (this.events.length === 0 && digest(this.display) === record.hash && !record.registered) return 'unsubmitted'
    return 'unknown'
  }
}
export class Probe {
  constructor(dir, host) {
    this.dir = resolve(dir)
    this.host = host
  }
  get path() { return join(this.dir, 'record.json') }
  async #read() { return JSON.parse(await readFile(this.path, 'utf8')) }
  async #save(record, failSave = false) {
    if (failSave) throw new Error('ENOSPC (injected)')
    const temp = join(this.dir, 'record.tmp')
    await writeFile(temp, JSON.stringify(record))
    await rename(temp, this.path)
  }
  async recover() {
    const record = await this.#read()
    if (record.session !== this.host.session || record.observation !== this.host.observation) throw new Error('scope denied')
    if (digest(record.display) !== record.hash) throw new Error('evidence corrupt')
    return { status: this.host.outcome(record), display: record.display }
  }
  stage(options = {}) {
    const run = async () => {
      if (options.disabled) return 'disabled'
      let record
      try {
        record = await this.#read()
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (record) {
        if (record.session !== this.host.session || record.observation !== this.host.observation) throw new Error('scope denied')
        const status = this.host.outcome(record)
        if (digest(record.display) !== record.hash) throw new Error('evidence corrupt')
        if (status === 'committed') {
          if (!record.registered) await this.#save({ ...record, registered: true })
          return 'committed'
        }
        if (status !== 'unsubmitted') return 'unknown'
        if (!options.retry) return 'unsubmitted'
      } else {
        if (!this.host.events || this.host.events.length !== 0 || this.host.display !== this.host.original) return 'unknown'
        record = { session: this.host.session, observation: this.host.observation, display: this.host.display, hash: digest(this.host.display), operation: randomUUID(), registered: false }
        await this.#save(record, options.failSave)
      }
      if (options.afterSave) await options.afterSave()
      if (options.signal?.aborted) return 'unsubmitted'
      if (options.beforeReplace) await options.beforeReplace()
      if (options.signal?.aborted) return 'unsubmitted'
      this.host.replace(record.session, record.observation, record.hash, record.operation)
      if (options.interruptAfterReplace) return 'interrupted'
      await this.#save({ ...record, registered: true })
      return 'committed'
    }
    const pending = (queues.get(this.dir) ?? Promise.resolve()).then(run)
    const settled = pending.catch(() => {})
    queues.set(this.dir, settled)
    settled.then(() => { if (queues.get(this.dir) === settled) queues.delete(this.dir) })
    return pending
  }
}
