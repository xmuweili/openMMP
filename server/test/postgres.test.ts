import assert from 'node:assert/strict'
import { test } from 'node:test'
import pg from 'pg'

test('the test database is Postgres 16 or newer', async () => {
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await client.connect()
  const { rows } = await client.query<{ server_version_num: string }>('show server_version_num')
  await client.end()
  assert.ok(Number(rows[0]!.server_version_num) >= 160000)
})
