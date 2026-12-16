import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { withApp } from '../src/db.ts'
import { enqueue, Worker, type Handler } from '../src/jobs.ts'
import { insertApp, testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())
const appId = await insertApp(pool)
beforeEach(() => pool.query('delete from mmp.jobs'))

const add = (n = 0) => withApp(pool, appId, (db) => enqueue(db, appId, 'work', { n }))
const rows = async () => (await pool.query('select status, attempts, last_error from mmp.jobs')).rows
const makeDue = () => pool.query('update mmp.jobs set run_at = now()')
const worker = (work: Handler, options = {}) => new Worker(pool, { work }, options)
const fail: Handler = async () => { throw new Error('boom') }

test('a finished job is removed', async () => {
  await add(7)
  const seen: unknown[] = []
  const w = worker(async (job) => { seen.push(job.payload.n) })
  assert.equal(await w.runOne(), true)
  assert.equal(await w.runOne(), false)
  assert.deepEqual(seen, [7])
  assert.deepEqual(await rows(), [])
})

test('a job exists only if the transaction that added it commits', async () => {
  await assert.rejects(withApp(pool, appId, async (db) => {
    await enqueue(db, appId, 'work', {})
    throw new Error('changed my mind')
  }))
  assert.deepEqual(await rows(), [])
})

test('a failed job waits, retries and finally stops', async () => {
  await add()
  const w = worker(fail)
  await w.runOne()
  assert.deepEqual(await rows(), [{ status: 'queued', attempts: 1, last_error: 'boom' }])
  assert.equal(await w.runOne(), false, 'not due yet')
  for (let i = 0; i < 9; i++) { await makeDue(); await w.runOne() }
  assert.deepEqual(await rows(), [{ status: 'failed', attempts: 10, last_error: 'boom' }])
  await makeDue()
  assert.equal(await w.runOne(), false)
})

test('a job whose worker died runs again, and the dead worker cannot finish it', async () => {
  await add()
  let finishFirst!: () => void
  const first = worker(() => new Promise<void>((resolve) => { finishFirst = resolve }), { leaseSeconds: 0.2 })
  const stuck = first.runOne()
  await new Promise((resolve) => setTimeout(resolve, 400))

  let runs = 0
  await worker(async () => { runs++; throw new Error('second') }).runOne()
  finishFirst()
  await stuck
  assert.equal(runs, 1)
  assert.deepEqual(await rows(), [{ status: 'queued', attempts: 2, last_error: 'second' }])
})

test('several workers never take the same job', async () => {
  for (let n = 0; n < 30; n++) await add(n)
  const seen: unknown[] = []
  const w = worker(async (job) => { seen.push(job.payload.n) })
  await Promise.all(Array.from({ length: 5 }, async () => { while (await w.runOne()); }))
  assert.equal(seen.length, 30)
  assert.equal(new Set(seen).size, 30)
})

test('stop lets the current job finish', async () => {
  await add()
  let done = false
  let began!: () => void
  const running = new Promise<void>((resolve) => { began = resolve })
  const w = worker(async () => { began(); await new Promise((resolve) => setTimeout(resolve, 100)); done = true }, { pollMs: 10 })
  w.start()
  await running
  await w.stop()
  assert.equal(done, true)
  assert.deepEqual(await rows(), [])
})
