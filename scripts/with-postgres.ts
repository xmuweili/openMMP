// Runs a command with a throwaway Postgres: node scripts/with-postgres.ts <command...>
// Real Postgres binaries come from npm, so neither Docker nor an install is needed.
// Set TEST_DATABASE_URL to use a server you already have.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'

const [command, ...args] = process.argv.slice(2)
if (!command) throw new Error('usage: with-postgres <command...>')

function run(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command!, args, {
      stdio: 'inherit',
      env: { ...process.env, TEST_DATABASE_URL: url },
    })
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
}

if (process.env.TEST_DATABASE_URL) {
  process.exit(await run(process.env.TEST_DATABASE_URL))
}

const directory = await mkdtemp(join(tmpdir(), 'openmmp-pg-'))
const port = await freePort()
const log: string[] = []
const postgres = new EmbeddedPostgres({
  databaseDir: join(directory, 'data'),
  port,
  user: 'postgres',
  password: 'postgres',
  persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
  onLog: (line) => log.push(String(line)),
  onError: (line) => log.push(String(line)),
})

let code = 1
try {
  await postgres.initialise()
  await postgres.start()
  code = await run(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`)
} catch (error) {
  console.error(log.join('\n'))
  console.error(error)
} finally {
  await postgres.stop().catch(() => {})
  await rm(directory, { recursive: true, force: true })
}
process.exitCode = code
