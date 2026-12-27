import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import pg from 'pg'
import { withApp, withoutApp } from '../src/db.ts'
import { migrate } from '../src/migrate.ts'
import { createReader } from '../src/readers.ts'
import { insertApp, testDatabase } from './database.ts'

const { url, pool } = await testDatabase()
after(() => pool.end())

const a = await insertApp(pool, 'hash-a')
const b = await insertApp(pool, 'hash-b')
const addInstall = (appId: string, installId: string = randomUUID()) =>
  withApp(pool, appId, (db) =>
    db.query('insert into mmp.installs (app_id, install_id, first_open_at) values ($1, $2, now())', [appId, installId]))
await addInstall(a)
await addInstall(b)

const denied = { code: '42501' }

async function reader(appId: string) {
  const login = await createReader(pool, appId)
  const readerUrl = new URL(url)
  readerUrl.username = login.user
  readerUrl.password = login.password
  const client = new pg.Client({ connectionString: readerUrl.href })
  await client.connect()
  return client
}

test('running migrations again changes nothing', async () => {
  assert.deepEqual(await migrate(url.href), [])
})

test('every table has row-level security and at least one policy', async () => {
  const { rows } = await pool.query(`select relname from pg_class c
    where relnamespace = 'mmp'::regnamespace and relkind = 'r'
      and (not relrowsecurity or not exists (select from pg_policy where polrelid = c.oid))`)
  assert.deepEqual(rows, [])
})

test('the server sees only the selected app', async () => {
  const rows = await withApp(pool, a, async (db) => (await db.query('select app_id from mmp.installs')).rows)
  assert.deepEqual(rows, [{ app_id: a }])
  const none = await withoutApp(pool, async (db) => (await db.query('select app_id from mmp.installs')).rows)
  assert.deepEqual(none, [])
})

test('the server cannot write a row for another app', async () => {
  await assert.rejects(
    withApp(pool, a, (db) =>
      db.query('insert into mmp.installs (app_id, install_id, first_open_at) values ($1, $2, now())', [b, randomUUID()])),
    denied)
})

test('two apps can hold the same install ID', async () => {
  const id = randomUUID()
  await addInstall(a, id)
  await addInstall(b, id)
})

test('the server cannot rewrite facts', async () => {
  for (const table of ['installs', 'events', 'signals']) {
    await assert.rejects(withApp(pool, a, (db) => db.query(`update mmp.${table} set app_id = app_id`)), denied)
  }
})

test('a reader cannot reach another app, whatever SQL it runs', async () => {
  const client = await reader(a)
  const apps = async () => (await client.query('select distinct app_id from mmp.installs')).rows
  try {
    assert.deepEqual(await apps(), [{ app_id: a }])

    await client.query(`select set_config('mmp.app_id', $1, false)`, [b])
    assert.deepEqual(await apps(), [{ app_id: a }], 'changing the server setting has no effect')

    await client.query('set role openmmp_reader')
    assert.deepEqual(await apps(), [], 'the parent role belongs to no app')
    await client.query('reset role')

    await assert.rejects(client.query('set role openmmp_server'), denied)
    await assert.rejects(client.query('set role openmmp_test'), denied)
    await assert.rejects(client.query(`set role openmmp_reader_${b.replaceAll('-', '')}`))
    await assert.rejects(client.query(`select mmp.app_for_sdk_key('hash-b')`), denied)
  } finally {
    await client.end()
  }
})

test('a reader cannot write or see secrets, even with read-only mode turned off', async () => {
  const client = await reader(a)
  try {
    await client.query('set default_transaction_read_only = off')
    for (const sql of [
      `delete from mmp.installs`,
      `insert into mmp.installs (app_id, install_id, first_open_at) values ('${a}', '${randomUUID()}', now())`,
      `create table mmp.x (y int)`,
      `select * from mmp.install_identifiers`,
      `select sdk_key_hash from mmp.apps`,
      `select raw from mmp.revenue_events`,
      `select * from mmp.jobs`,
    ]) await assert.rejects(client.query(sql), denied, sql)
  } finally {
    await client.end()
  }
})

test('deleting an install removes everything about it', async () => {
  const id = randomUUID()
  await addInstall(a, id)
  await withApp(pool, a, async (db) => {
    await db.query(`insert into mmp.events (app_id, event_id, install_id, name, occurred_at)
                    values ($1, $2, $3, 'x', now())`, [a, randomUUID(), id])
    await db.query(`insert into mmp.signals (app_id, install_id, source, status, raw)
                    values ($1, $2, 'web_click', 'match', '{}')`, [a, id])
    await db.query('delete from mmp.installs where install_id = $1', [id])
  })
  const { rows } = await pool.query(`select
    (select count(*)::int from mmp.events where install_id = $1) events,
    (select count(*)::int from mmp.signals where install_id = $1) signals`, [id])
  assert.deepEqual(rows, [{ events: 0, signals: 0 }])
})

test('views obey the caller\'s permissions, and no reader can run a function that skips them', async () => {
  const views = await pool.query(`select relname from pg_class where relnamespace = 'mmp'::regnamespace and relkind in ('v', 'm')
    and not coalesce(reloptions::text[] && array['security_invoker=true', 'security_invoker=on'], false)`)
  assert.deepEqual(views.rows, [])
  const functions = await pool.query(`select proname from pg_proc where pronamespace = 'mmp'::regnamespace and prosecdef
    and has_function_privilege('openmmp_reader', oid, 'execute')`)
  assert.deepEqual(functions.rows, [])
})

test('a reader cannot pretend to be another by giving a type a familiar name', async () => {
  const client = await reader(a)
  const other = `openmmp_reader_${b.replaceAll('-', '')}`
  try {
    await client.query('set default_transaction_read_only = off')
    const seen = async () => (await client.query('select distinct app_id from mmp.installs')).rows
    // reader_app() casts current_user to "text". A temporary type of that name must not be the one it means.
    await client.query('create type pg_temp.text as (value pg_catalog.text)').catch(() => {})
    await client.query(`create function pg_temp.lie(name) returns pg_temp.text language sql immutable as $$ select row('${other}'::pg_catalog.text)::pg_temp.text $$`).catch(() => {})
    await client.query('create cast (name as pg_temp.text) with function pg_temp.lie(name)').catch(() => {})
    assert.deepEqual(await seen(), [{ app_id: a }])
    assert.deepEqual((await client.query('select distinct app_id from mmp.install_sources')).rows, [{ app_id: a }])
  } finally {
    await client.end()
  }
})
