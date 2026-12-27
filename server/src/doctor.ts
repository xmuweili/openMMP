// npm run doctor -w @openmmp/server [-- --app <app id>]
// Checks every app, or one. Ends with status 0 only when all are green, so a coding agent can loop on it.
import { parseArgs } from 'node:util'
import { runChecks, type Check, type State } from './checks.ts'
import { createPool } from './db.ts'
import { uuid } from './ingest.ts'

const { values } = parseArgs({ options: { app: { type: 'string' } } })
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
const only = values.app === undefined ? null : uuid.parse(values.app)

const print = ({ check, state, evidence, next }: Check) =>
  console.log(`${state.padEnd(9)} ${check.padEnd(14)} ${evidence}${next ? `\n${' '.repeat(25)}Next: ${next}` : ''}`)
const stop = (evidence: string, next: string) => {
  print({ check: 'server', state: 'problem', evidence, next })
  process.exitCode = 1
}

const pool = createPool(url)
try {
  const { rows } = await pool.query<{ app_id: string }>(
    'select app_id from mmp.apps where $1::uuid is null or app_id = $1 order by created_at', [only])
  if (rows.length === 0) {
    if (only) stop('No app has that ID.', 'Leave out --app to check every app.')
    else stop('The database answers, but no app is registered.', 'docker compose exec -T server npm run -s create-app -w @openmmp/server -- --name "My app" --platform ios --store-id 123456789 (prints the SDK key once)')
  }
  for (const { app_id: id } of rows) {
    const { app, checks, green } = await runChecks(pool, id)
    const named = (state: State) => checks.filter((one) => one.state === state).map((one) => one.check).join(', ') || 'none'
    console.log(`${app.name} (${app.platform}) ${app.id}`)
    checks.forEach(print)
    console.log(`${green ? 'Green.' : `Not green. Problem: ${named('problem')}. Waiting: ${named('waiting')}.`} Not used: ${named('not used')}.\n`)
    if (!green) process.exitCode = 1
  }
} catch (error) {
  stop(`The checks could not finish: ${(error as Error).message || (error as { code?: string }).code}.`, 'docker compose ps, then docker compose logs --tail 50 server postgres')
} finally {
  await pool.end()
}
