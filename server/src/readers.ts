import { randomBytes } from 'node:crypto'
import pg from 'pg'

/**
 * Creates, or gives a new password to, the read-only login for one app. The
 * login's name decides which app it sees, so SQL run through it cannot switch.
 */
export async function createReader(pool: pg.Pool, appId: string): Promise<{ user: string; password: string }> {
  const hex = appId.replaceAll('-', '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('app ID must be a UUID')
  const user = `openmmp_reader_${hex}`
  const password = randomBytes(24).toString('hex')
  const exists = await pool.query('select from pg_roles where rolname = $1', [user])
  if (exists.rowCount === 0) {
    await pool.query(`create role ${user} login connection limit 5 in role openmmp_reader password '${password}'`)
  } else {
    await pool.query(`alter role ${user} password '${password}'`)
  }
  // Only defaults: the query tool must also set these, because SQL can change them.
  await pool.query(`alter role ${user} set default_transaction_read_only = on`)
  await pool.query(`alter role ${user} set statement_timeout = '10s'`)
  return { user, password }
}
