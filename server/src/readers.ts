import { randomBytes } from 'node:crypto'
import type { Socket } from 'node:net'
import pg from 'pg'
import { parse } from 'pg-connection-string'
import { RequestError, Turns } from './turns.ts'

/**
 * Creates, or gives a new password to, the read-only login for one app. The
 * login's name decides which app it sees, so SQL run through it cannot switch.
 */
export async function createReader(pool: pg.Pool, appId: string): Promise<{ user: string; password: string; database: string }> {
  const hex = appId.replaceAll('-', '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('app ID must be a UUID')
  const user = `openmmp_reader_${hex}`
  const password = randomBytes(24).toString('hex')
  const exists = await pool.query('select from pg_roles where rolname = $1', [user])
  if (exists.rowCount === 0) {
    await pool.query(`create role ${user} login connection limit 1 in role openmmp_reader password '${password}'`)
  } else {
    await pool.query(`alter role ${user} connection limit 1 password '${password}'`)
  }
  // Only defaults: the query tool must also set these, because SQL can change them.
  await pool.query(`alter role ${user} set default_transaction_read_only = on`)
  await pool.query(`alter role ${user} set statement_timeout = '10s'`)
  // Otherwise a failed query can write a value of any size to the server's log. Only
  // a superuser may set this, unless one has allowed it.
  const { database, may_set } = (await pool.query<{ database: string; may_set: boolean }>(
    `select current_database() as database, has_parameter_privilege('log_min_messages', 'set') as may_set`)).rows[0]!
  if (may_set) await pool.query(`alter role ${user} set log_min_messages = fatal`)
  return { user, password, database }
}

const MAX_ROWS = 200
const MAX_CHARS = 40_000 // more than this and some assistants save the answer to a file instead of reading it
/** Room for the largest allowed answer. Beyond it the connection is cut, since one huge value would end this process. */
const MAX_BYTES = 35_000_000
const logins = new Map<string, Awaited<ReturnType<typeof createReader>>>() // the passwords live only here
const turns = new Turns(6)

/**
 * Runs someone else's SQL as the app's own login, in a connection used once.
 * Rows come back as JSON text.
 */
export function queryAsReader(pool: pg.Pool, appId: string, sql: string): Promise<{ rows: string[]; more: boolean }> {
  return turns.run(appId, () => run(pool, appId, sql))
}

/**
 * A few things in Postgres, such as comparing two huge arrays, notice neither a
 * time limit nor a cancelled connection, and hold a processor until they finish.
 * So a login may have one connection, and nobody's SQL runs behind two of those.
 */
async function refuseIfBusy(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ n: number }>(
    `select count(*)::int as n from pg_stat_activity where usename like 'openmmp\\_reader\\_%' and state = 'active'`)
  if (rows[0]!.n >= 2) throw new RequestError('earlier queries are still running in the database; try again later')
}

async function connect(pool: pg.Pool, appId: string): Promise<pg.Client> {
  await refuseIfBusy(pool)
  const giveUp = Date.now() + 2_000
  for (let retry = true; ;) {
    const login = logins.get(appId) ?? await createReader(pool, appId)
    logins.set(appId, login)
    // Taken apart rather than edited as a URL: a user given as ?user= would win over ours.
    const client = new pg.Client({
      ...parse(pool.options.connectionString!) as unknown as pg.ClientConfig, ...login,
      connectionTimeoutMillis: 5_000,
      query_timeout: 12_000, // for what does not notice statement_timeout
    })
    client.on('error', () => {}) // the query itself reports it
    try {
      await client.connect()
      return client
    } catch (error) {
      const { code } = error as { code?: string }
      if (code === '53300') { // the last connection is still closing, or stuck
        if (Date.now() > giveUp) throw new RequestError('the last query is still running in the database; try again later')
        await new Promise((resolve) => setTimeout(resolve, 50))
        continue
      }
      // Another copy of the server, started during an update, has set its own password.
      if (!retry || code !== '28P01') throw error
      retry = false
      logins.delete(appId)
    }
  }
}

async function run(pool: pg.Pool, appId: string, sql: string) {
  const client = await connect(pool, appId)
  const { stream } = (client as unknown as { connection: { stream: Socket } }).connection
  let bytes = 0
  stream.on('data', (chunk: Buffer) => {
    if ((bytes += chunk.length) > MAX_BYTES) stream.destroy()
  })
  try {
    // The login decides what is seen, so nothing runs before it is certain which one this is.
    const { user } = (await client.query<{ user: string }>('select current_user::text as user')).rows[0]!
    if (user !== logins.get(appId)?.user) throw new Error('connected as someone other than the app\'s reader')
    // Planned for all rows, not the first few, and without the joins that
    // Postgres picks when it guesses far too few rows.
    await client.query(`begin read only; set local statement_timeout = '10s'; set local time zone 'UTC';
      set local cursor_tuple_fraction = 1; set local enable_nestloop = off`)
    // Postgres's own grammar is the guard: a cursor takes only a query, and the extended
    // protocol only one statement. Without queryMode, pg would run "select 1; commit; ...".
    const declare = {
      queryMode: 'extended',
      text: `declare result no scroll cursor for
        select left(row_to_json(openmmp_row.*)::text, ${MAX_CHARS + 1}) as line from (${sql.trim().replace(/;$/, '')}\n) openmmp_row`,
    }
    await client.query(declare)
    const { rows } = await client.query<{ line: string }>(`fetch ${MAX_ROWS + 1} from result`)
    // Kept as text: parsing would merge two columns of the same name and round large numbers.
    let size = 0
    const kept: string[] = []
    for (const { line } of rows.slice(0, MAX_ROWS)) {
      if ((size += line.length) > MAX_CHARS) break
      kept.push(line)
    }
    if (rows.length > 0 && kept.length === 0) throw new RequestError('the first row is longer than 40,000 characters; select fewer columns')
    return { rows: kept, more: kept.length < rows.length }
  } catch (error) {
    if (bytes > MAX_BYTES) throw new RequestError('the answer is far too large; select less')
    // An error can quote a whole value.
    if (error instanceof pg.DatabaseError) throw new RequestError([error.message, error.hint].filter(Boolean).join(' ').slice(0, 1000))
    if ((error as Error).message === 'Query read timeout') throw new RequestError('the query took too long')
    throw error
  } finally {
    await client.end().catch(() => {})
  }
}
