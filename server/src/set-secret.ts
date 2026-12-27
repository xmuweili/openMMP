// echo "$KEY" | npm run set-secret -w @openmmp/server -- --app <app id> --name meta-key
// npm run set-secret -w @openmmp/server -- --app <app id> --name revenuecat
// npm run set-secret -w @openmmp/server -- --app <app id> --name mcp
import { randomBytes } from 'node:crypto'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { hashKey } from './apps.ts'
import { createPool } from './db.ts'

const { values } = parseArgs({ options: { app: { type: 'string' }, name: { type: 'string' } } })
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
if (!values.app || !['meta-key', 'revenuecat', 'mcp'].includes(values.name ?? '')) {
  throw new Error('usage: --app <app id> --name meta-key (value on standard input) | revenuecat | mcp (these make a new one)')
}

async function save(column: 'meta_key' | 'revenuecat_key_hash' | 'mcp_key_hash', value: string) {
  const pool = createPool(url!)
  try {
    const { rowCount } = await pool.query(`update mmp.apps set ${column} = $2 where app_id::text = $1`, [values.app, value])
    if (!rowCount) throw new Error('no app with that ID')
  } finally {
    await pool.end()
  }
}

if (values.name === 'meta-key') {
  // From standard input, so that it does not end up in the shell's history or the process list.
  // Meta's dashboard has been seen to add a letter after the 64 digits.
  const key = /^([0-9a-f]{64})M?$/.exec((await text(process.stdin)).trim())?.[1]
  if (!key) throw new Error('that is not a Meta install referrer key: expected 64 characters, 0-9 and a-f')
  await save('meta_key', key)
  console.log('Saved.')
} else {
  // RevenueCat sends the bare key; assistants add "Bearer".
  const isMcp = values.name === 'mcp'
  const key = `${isMcp ? 'omr' : 'omw'}_${randomBytes(32).toString('base64url')}`
  await save(isMcp ? 'mcp_key_hash' : 'revenuecat_key_hash', hashKey(key))
  console.log(`Authorization: ${isMcp ? 'Bearer ' : ''}${key}\nIt is not stored and will not be shown again. Any earlier one has stopped working.`)
}
