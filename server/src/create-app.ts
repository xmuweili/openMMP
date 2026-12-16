// npm run create-app -w @openmmp/server -- --name "My app" --platform ios --store-id 123 [--rules openmmp.yaml]
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { createApp } from './apps.ts'
import { createPool } from './db.ts'
import { migrate } from './migrate.ts'

const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    platform: { type: 'string' },
    'store-id': { type: 'string' },
    rules: { type: 'string' },
  },
})
const { name, platform, 'store-id': storeId, rules } = values
const url = process.env.DATABASE_URL
if (!url) throw new Error('set DATABASE_URL')
if (!name || !storeId || (platform !== 'ios' && platform !== 'android')) {
  throw new Error('usage: --name <name> --platform ios|android --store-id <id> [--rules openmmp.yaml]')
}
const rulesYaml = await readFile(rules ?? new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')

await migrate(url)
const pool = createPool(url)
try {
  const { appId, sdkKey } = await createApp(pool, { name, platform, storeId, rulesYaml })
  console.log(`App ID:  ${appId}\nSDK key: ${sdkKey}\nThe key is not stored and will not be shown again.`)
} finally {
  await pool.end()
}
