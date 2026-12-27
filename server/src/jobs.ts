import type pg from 'pg'
import { withoutApp, type Client } from './db.ts'

export interface Job {
  job_id: string
  app_id: string
  kind: string
  payload: Record<string, unknown>
  attempts: number
  max_attempts: number
}

/** Must tolerate running twice: a worker that dies mid-job has it run again. */
export type Handler = (job: Job) => Promise<void>

/** Adds a job in the caller's transaction, so it exists only if their write does. */
export async function enqueue(
  db: Client, appId: string, kind: string, payload: Record<string, unknown>, maxAttempts = 10,
): Promise<void> {
  await db.query('insert into mmp.jobs (app_id, kind, payload, max_attempts) values ($1, $2, $3, $4)',
    [appId, kind, JSON.stringify(payload), maxAttempts])
}

/** 10s, 20s, 40s... up to 6 hours, with up to a quarter taken off so failures spread out. */
const backoffSeconds = (attempts: number) => Math.min(10 * 2 ** (attempts - 1), 21_600) * (1 - Math.random() / 4)

export class Worker {
  readonly #pool: pg.Pool
  readonly #handlers: Record<string, Handler>
  readonly #leaseSeconds: number
  readonly #pollMs: number
  #stopping = new AbortController()
  #loop: Promise<void> | undefined

  constructor(pool: pg.Pool, handlers: Record<string, Handler>, { leaseSeconds = 300, pollMs = 1000 } = {}) {
    this.#pool = pool
    this.#handlers = handlers
    this.#leaseSeconds = leaseSeconds
    this.#pollMs = pollMs
  }

  /** Runs one due job. Returns false when there is none. */
  async runOne(): Promise<boolean> {
    // Pushing run_at forward is the lease: if this process dies, the job comes due again by itself.
    const job = await withoutApp(this.#pool, async (db) => (await db.query<Job>(
      `update mmp.jobs set attempts = attempts + 1, run_at = now() + make_interval(secs => $1)
       where job_id = (select job_id from mmp.jobs where status = 'queued' and run_at <= now()
                       order by run_at for update skip locked limit 1)
       returning job_id, app_id, kind, payload, attempts, max_attempts`, [this.#leaseSeconds])).rows[0])
    if (!job) return false

    let failure: string | undefined
    if (job.attempts > job.max_attempts) {
      failure = 'the worker stopped during every attempt'
    } else {
      try {
        const handler = this.#handlers[job.kind]
        if (!handler) throw new Error(`no handler for job kind ${job.kind}`)
        await handler(job)
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
        console.error(`job ${job.job_id} (${job.kind}) attempt ${job.attempts} failed: ${failure}`)
      }
    }

    // Matching on attempts leaves the job alone if the lease ran out and another worker took it.
    await withoutApp(this.#pool, (db) => failure === undefined
      ? db.query('delete from mmp.jobs where job_id = $1 and attempts = $2', [job.job_id, job.attempts])
      : db.query(
        `update mmp.jobs set last_error = $3, status = $4, run_at = now() + make_interval(secs => $5)
         where job_id = $1 and attempts = $2`,
        [job.job_id, job.attempts, failure, job.attempts >= job.max_attempts ? 'failed' : 'queued', backoffSeconds(job.attempts)]))
    return true
  }

  start(): void {
    this.#loop ??= this.#run()
  }

  /** Finishes the current job, then stops. */
  async stop(): Promise<void> {
    this.#stopping.abort()
    await this.#loop
  }

  async #run(): Promise<void> {
    const { signal } = this.#stopping
    while (!signal.aborted) {
      const worked = await this.runOne().catch((error: Error) => {
        console.error('job queue unavailable:', error.message)
        return false
      })
      if (!worked && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
          const timer = setTimeout(done, this.#pollMs)
          signal.addEventListener('abort', done)
        })
      }
    }
  }
}
