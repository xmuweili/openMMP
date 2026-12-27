import pg from 'pg'

export type Client = pg.PoolClient

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString })
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', (error) => console.error('postgres connection lost:', error.message))
  return pool
}

async function transaction<T>(pool: pg.Pool, appId: string, work: (client: Client) => Promise<T>, begin = 'begin') {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query(begin)
    await client.query('set local role openmmp_server')
    await client.query(`select set_config('mmp.app_id', $1, true)`, [appId])
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch((e: Error) => { broken = e })
    throw error
  } finally {
    client.release(broken)
  }
}

/** Runs `work` in a transaction that can only see one app's rows. */
export function withApp<T>(pool: pg.Pool, appId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return transaction(pool, appId, work)
}

/** Like withApp, but every query sees the same moment and nothing can be written. */
export function withSnapshot<T>(pool: pg.Pool, appId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return transaction(pool, appId, work, 'begin isolation level repeatable read read only')
}

/** Runs `work` with no app selected: only the job queue and key lookup are visible. */
export function withoutApp<T>(pool: pg.Pool, work: (client: Client) => Promise<T>): Promise<T> {
  return transaction(pool, '', work)
}
