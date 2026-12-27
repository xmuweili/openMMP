// echo "$KEY" | npm run set-secret -w @openmmp/server -- --app <app id> --name meta-key
// Read from standard input so that it does not end up in the shell's history or the process list.
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { createPool } from './db.ts'

const { values } = parseArgs({ options: { app: { type: 'string' }, name: { type: 'string' } } })
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
if (!values.app || values.name !== 'meta-key') throw new Error('usage: --app <app id> --name meta-key, with the value on standard input')
// Meta's dashboard has been seen to add a letter after the 64 digits.
const value = /^([0-9a-f]{64})M?$/.exec((await text(process.stdin)).trim())?.[1]
if (!value) throw new Error('that is not a Meta install referrer key: expected 64 characters, 0-9 and a-f')

const pool = createPool(url)
try {
  const { rowCount } = await pool.query('update mmp.apps set meta_key = $2 where app_id::text = $1', [values.app, value])
  if (!rowCount) throw new Error('no app with that ID')
  console.log('Saved.')
} finally {
  await pool.end()
}
