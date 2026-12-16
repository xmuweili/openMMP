import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'

const directory = new URL('../migrations/', import.meta.url)

/** Applies pending migrations, each in its own transaction. Returns the names applied. */
export async function migrate(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString })
  await client.connect()
  const applied: string[] = []
  try {
    // Held until disconnect, so two servers starting together take turns.
    await client.query(`select pg_advisory_lock(hashtext('openmmp migrations'))`)
    await client.query(`create table if not exists public.openmmp_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`)
    const done = new Map(
      (await client.query<{ name: string; checksum: string }>('select name, checksum from public.openmmp_migrations'))
        .rows.map((row) => [row.name, row.checksum]),
    )
    for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, directory), 'utf8')
      const checksum = createHash('sha256').update(sql).digest('hex')
      if (done.has(name)) {
        if (done.get(name) !== checksum) throw new Error(`${name} changed after it was applied; add a new migration instead`)
        continue
      }
      await client.query('begin')
      await client.query(sql)
      await client.query('insert into public.openmmp_migrations (name, checksum) values ($1, $2)', [name, checksum])
      await client.query('commit')
      applied.push(name)
    }
  } finally {
    await client.end()
  }
  return applied
}
