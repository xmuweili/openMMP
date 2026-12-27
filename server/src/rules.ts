// npm run rules -w @openmmp/server -- --app <app id> [--version 1]               prints the rules in force, or an earlier version
// npm run rules -w @openmmp/server -- --app <app id> --preview < openmmp.yaml    shows what these rules would move
// npm run rules -w @openmmp/server -- --app <app id> --activate < openmmp.yaml   puts them in force
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { formatRules, parseRules, type Rules } from '@openmmp/engine'
import { activateRules } from './activate-rules.ts'
import { createPool, withApp } from './db.ts'
import { uuid } from './ingest.ts'
import { preview } from './replay.ts'

const { values } = parseArgs({
  options: { app: { type: 'string' }, version: { type: 'string' }, preview: { type: 'boolean' }, activate: { type: 'boolean' } },
})
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
if (!values.app || [values.version, values.preview, values.activate].filter((value) => value !== undefined).length > 1) {
  throw new Error('usage: --app <app id> [--version <number> | --preview < openmmp.yaml | --activate < openmmp.yaml]')
}
const app = uuid.parse(values.app)
const pool = createPool(url)
try {
  if (values.preview) {
    console.log(JSON.stringify(await preview(pool, app, await text(process.stdin)), null, 2))
  } else if (values.activate) {
    const { version, replaced } = await activateRules(pool, app, parseRules(await text(process.stdin)))
    console.log(`Version ${version} is in force, for past installs too. Before it was version ${replaced}.`)
  } else {
    const found = await withApp(pool, app, async (db) => (await db.query<{ version: number; rules: Rules }>(
      `select version, rules from mmp.rule_sets where activated_at <= now() and ($1::int is null or version = $1)
       order by activated_at desc, version desc limit 1`, [values.version ?? null])).rows[0])
    if (!found) throw new Error('no such app or version')
    // Not on standard output, which is meant to become a file.
    console.error(`version ${found.version}`)
    process.stdout.write(formatRules(found.rules))
  }
} finally {
  await pool.end()
}
