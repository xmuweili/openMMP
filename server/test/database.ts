import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { createPool } from '../src/db.ts'
import { migrate } from '../src/migrate.ts'

/**
 * A new migrated database. Owned by an ordinary role, not a superuser, because
 * superusers skip row-level security and hosted Postgres rarely offers one.
 */
export async function testDatabase() {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  await admin.query(`do $$ begin
    if not exists (select from pg_roles where rolname = 'openmmp_test') then
      create role openmmp_test login createrole password 'test';
    end if; end $$`)
  const name = `openmmp_${randomBytes(6).toString('hex')}`
  await admin.query(`create database ${name} owner openmmp_test`)
  await admin.end()

  const url = new URL(process.env.TEST_DATABASE_URL!)
  url.pathname = name
  url.username = 'openmmp_test'
  url.password = 'test'
  await migrate(url.href)
  return { url, pool: createPool(url.href) }
}

export async function insertApp(pool: pg.Pool, keyHash: string = randomUUID()): Promise<string> {
  const appId = randomUUID()
  await pool.query(
    `insert into mmp.apps (app_id, name, platform, store_id, sdk_key_hash) values ($1, 'App', 'ios', $2, $3)`,
    [appId, randomUUID(), keyHash],
  )
  return appId
}
