// npm run report -w @openmmp/server -- --app <app id> [--by campaign|page|version|source|network] [--from 2026-11-01] [--to 2026-11-30]
import { parseArgs } from 'node:util'
import { createPool } from './db.ts'
import { uuid } from './ingest.ts'
import { report, reportInput } from './reports.ts'

const { values: { app, ...input } } = parseArgs({
  options: { app: { type: 'string' }, by: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } },
})
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
const pool = createPool(url)
try {
  console.log(JSON.stringify(await report(pool, uuid.parse(app), reportInput.parse(input)), null, 2))
} finally {
  await pool.end()
}
