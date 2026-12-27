import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createApi } from '../src/api.ts'
import { createApp } from '../src/apps.ts'
import { campaignToken, trafficSource } from '../src/web.ts'
import { testDatabase } from './database.ts'

const { pool } = await testDatabase()
after(() => pool.end())

const rulesYaml = await readFile(new URL('../../openmmp.example.yaml', import.meta.url), 'utf8')
const ios = await createApp(pool, { name: 'iOS', platform: 'ios', storeId: '123', rulesYaml, appleProviderToken: '99' })
const android = await createApp(pool, { name: 'Android', platform: 'android', storeId: 'com.example.app', rulesYaml })
const api = createApi(pool, { clientIp: () => 'test', requestsPerMinute: 10_000 })
const script = await (await api.request('/openmmp.js')).text()

const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'
const post = (body: unknown, agent = SAFARI) =>
  api.request('/v1/web', { method: 'POST', headers: { 'user-agent': agent }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const views = async (appId: string, page: string) =>
  (await pool.query('select * from mmp.web_page_views where app_id = $1 and page = $2', [appId, page])).rows
const clicks = async (appId: string, page: string) =>
  (await pool.query('select * from mmp.web_clicks where app_id = $1 and page = $2 order by clicked_at', [appId, page])).rows

/** Opens a page with the script on it. `sent` resolves to the server's answers so far. */
function visit(url: string, { referrer = '', attributes = '', body = '', agent = SAFARI, touches = 5, hasClipboard = true } = {}) {
  const answers: Promise<Response>[] = []
  const dom = new JSDOM(`<body>${body}</body>`, {
    url, ...(referrer && { referrer }), runScripts: 'outside-only', pretendToBeVisual: true,
  })
  const { window } = dom
  const tag = new JSDOM(`<script src="https://m.example/openmmp.js" data-ios-key="${ios.sdkKey}" data-android-key="${android.sdkKey}"
    data-apple-provider="99" ${attributes}></script>`).window.document.querySelector('script')!
  Object.defineProperty(window.document, 'currentScript', { value: tag })
  const copied: string[] = []
  const navigator = { userAgent: agent, maxTouchPoints: touches, clipboard: hasClipboard ? { writeText: async (text: string) => { copied.push(text) } } : undefined }
  for (const [name, value] of Object.entries(navigator)) Object.defineProperty(window.navigator, name, { value })
  Object.assign(window, {
    Request: class { get keepalive() { return true } },
    fetch: (to: string, init: RequestInit) => {
      assert.equal(to, 'https://m.example/v1/web')
      const answer = Promise.resolve(post(init.body as string))
      answers.push(answer)
      return answer
    },
  })
  window.eval(script)
  return {
    window,
    copied,
    openmmp: (window as any).openmmp,
    sent: async () => (await Promise.all(answers)).map((answer) => answer.status),
    tap: (selector: string) => {
      const link = window.document.querySelector<HTMLAnchorElement>(selector)!
      link.addEventListener('click', (event) => event.preventDefault())
      link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
      return new URL(link.href)
    },
  }
}

const APPLE = '<a id="apple" href="https://apps.apple.com/us/app/example/id123"><span>Get the app</span></a>'
const GOOGLE = '<a id="google" data-openmmp-cta="hero" href="https://play.google.com/store/apps/details?id=com.example.app">Play</a>'

test('a visit is stored for both apps, without the query or the full referrer', async () => {
  const { sent } = visit('https://www.example.com/blog/kitchens/?email=a@b.c&utm_source=ig&utm_medium=social', {
    referrer: 'https://l.instagram.com/secret?u=1', attributes: 'data-version="hero-b"',
  })
  assert.deepEqual(await sent(), [204, 204])
  for (const { appId } of [ios, android]) {
    const [view] = await views(appId, '/blog/kitchens')
    assert.deepEqual(
      { version: view.page_version, source: view.source, referrer: view.referrer_host, utm: view.utm, visitor: view.visitor_id },
      { version: 'hero-b', source: 'social', referrer: 'l.instagram.com', utm: { utm_source: 'ig', utm_medium: 'social' }, visitor: null })
  }
})

test('tapping an App Store link adds the campaign and stores the click', async () => {
  const { tap, sent } = visit('https://example.com/ios-page', { body: APPLE, attributes: 'data-version="b"' })
  const url = tap('#apple')
  const token = campaignToken('/ios-page', 'b')
  assert.deepEqual(Object.fromEntries(url.searchParams), { pt: '99', ct: token, mt: '8' })
  assert.equal(url.pathname, '/us/app/example/id123')
  assert.deepEqual(await sent(), [204, 204, 204])
  const [click] = await clicks(ios.appId, '/ios-page')
  assert.deepEqual([click.page_version, click.cta, click.store, click.campaign_token, click.source], ['b', 'apple', 'app_store', token, 'direct'])
  assert.deepEqual(await clicks(android.appId, '/ios-page'), [])
  const { rows } = await pool.query('select page, page_version from mmp.web_campaigns where token = $1', [token])
  assert.deepEqual(rows, [{ page: '/ios-page', page_version: 'b' }])
})

test('tapping a Play link carries the click ID, and a second tap gets a new one', async () => {
  const { tap, sent } = visit('https://example.com/android-page?utm_source=news&utm_campaign=may', { body: GOOGLE })
  const ids = [tap('#google'), tap('#google')].map((url) => {
    assert.equal(url.searchParams.get('id'), 'com.example.app')
    const referrer = Object.fromEntries(new URLSearchParams(url.searchParams.get('referrer')!))
    const { openmmp_click: id, ...utm } = referrer
    assert.deepEqual(utm, { utm_source: 'news', utm_campaign: 'may' })
    return id
  })
  await sent()
  const stored = await clicks(android.appId, '/android-page')
  assert.equal(new Set(ids).size, 2)
  assert.deepEqual(stored.map((click) => click.click_id).sort(), ids.sort())
  assert.equal(stored[0].cta, 'hero')
})

test('campaigns and referrers the site set itself are kept', async () => {
  const { openmmp, sent } = visit('https://example.com/own')
  const apple = new URL(openmmp.link('https://apps.apple.com/app/id123?pt=7&ct=Spring%20Sale'))
  assert.deepEqual([apple.searchParams.get('pt'), apple.searchParams.get('ct')], ['7', 'Spring Sale'])
  const google = new URL(openmmp.link('https://play.google.com/store/apps/details?id=com.example.app&referrer=utm_source%3Dmine'))
  assert.match(google.searchParams.get('referrer')!, /^utm_source=mine&openmmp_click=[0-9a-f-]{36}$/)
  await sent()
  assert.equal((await clicks(ios.appId, '/own'))[0].campaign_token, 'spring sale')
  assert.equal((await pool.query(`select from mmp.web_campaigns where token = 'spring sale'`)).rowCount, 0)
})

test('other links are left alone, and other apps\' clicks are refused', async () => {
  const { openmmp, tap, sent } = visit('https://example.com/other', { body: '<a id="x" href="https://example.com/pricing?a=1">Pricing</a>' })
  assert.equal(tap('#x').href, 'https://example.com/pricing?a=1')
  assert.equal(openmmp.link('mailto:a@b.c'), 'mailto:a@b.c')
  assert.deepEqual(await sent(), [204, 204])
  openmmp.link('https://apps.apple.com/app/id999')
  assert.deepEqual(await sent(), [204, 204, 400])
  assert.deepEqual(await clicks(ios.appId, '/other'), [])
})

test('nothing is stored in the browser before consent; after it the current view gets the ID', async () => {
  const { window, openmmp, sent } = visit('https://example.com/consent')
  await sent()
  assert.equal(window.localStorage.length, 0)
  assert.equal(window.document.cookie, '')
  openmmp.consent(true)
  await sent()
  const stored = await views(ios.appId, '/consent')
  assert.deepEqual(stored.map((view) => view.visitor_id), [window.localStorage.getItem('openmmp_visitor')])
  openmmp.consent(false)
  assert.equal(window.localStorage.length, 0)
})

test('a single-page site reports its own route changes', async () => {
  const { window, openmmp, sent } = visit('https://example.com/spa-start?utm_source=x', { attributes: 'data-manual data-version="old"' })
  assert.deepEqual(await sent(), [])
  openmmp.page({ version: 'a' })
  window.history.pushState({}, '', '/spa-next')
  openmmp.page()
  await sent()
  const [start] = await views(ios.appId, '/spa-start')
  const [next] = await views(ios.appId, '/spa-next')
  assert.deepEqual([start.page_version, start.utm], ['a', { utm_source: 'x' }])
  assert.deepEqual([next.page_version, next.utm, next.source], [null, {}, 'internal'])
})

const CONSENT = 'data-consent="granted"'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'

test('a link back to the page is copied only where the site asked, the visitor agreed and it is of use', async () => {
  const at = 'https://example.com/copy?email=a@b.c'
  const { tap, copied, sent } = visit(at, { body: APPLE + GOOGLE, attributes: `data-paste ${CONSENT}` })
  tap('#google')
  assert.deepEqual(copied, [])
  tap('#apple')
  await sent()
  const [click] = await clicks(ios.appId, '/copy')
  assert.deepEqual(copied, [`https://example.com/copy?openmmp_click=${click.click_id}`])

  const others = { 'not asked for': { attributes: CONSENT }, 'no consent': { attributes: 'data-paste' },
    'a Mac': { attributes: `data-paste ${CONSENT}`, agent: MAC, touches: 0 } }
  for (const [name, options] of Object.entries(others)) {
    const page = visit(at, { body: APPLE, ...options })
    page.tap('#apple')
    assert.deepEqual(page.copied, [], name)
    await page.sent()
  }
  const ipad = visit(at, { body: APPLE, attributes: `data-paste ${CONSENT}`, agent: MAC })
  ipad.tap('#apple')
  assert.equal(ipad.copied.length, 1, 'an iPad')
  await ipad.sent()
})

test('a page without a clipboard still leads to the store', async () => {
  const { tap, sent } = visit('http://example.com/insecure', { body: APPLE, attributes: `data-paste ${CONSENT}`, hasClipboard: false })
  assert.equal(tap('#apple').hostname, 'apps.apple.com')
  assert.deepEqual(await sent(), [204, 204, 204])
})

test('who is signed in goes with the click, only after consent, and is not kept in the browser', async () => {
  const { window, openmmp, tap, sent } = visit('https://example.com/account', { body: APPLE })
  const signedIn = async () => (await pool.query(
    `select u.user_id from mmp.web_clicks c left join mmp.web_click_users u using (app_id, click_id)
     where app_id = $1 and page = '/account' order by c.clicked_at desc limit 1`, [ios.appId])).rows[0].user_id
  const after = async (change: () => void) => { change(); tap('#apple'); await sent(); return signedIn() }
  assert.equal(await after(() => openmmp.user(42)), null)
  assert.equal(await after(() => openmmp.consent(true)), '42')
  assert.doesNotMatch(JSON.stringify(window.localStorage), /42"/)
  assert.equal(await after(() => openmmp.user()), null)
  assert.equal(await after(() => { openmmp.user('u_1'); openmmp.consent(false) }), null)

  const early = visit('https://example.com/early', { body: APPLE + GOOGLE, attributes: `data-user="u_2" ${CONSENT}` })
  const bodies = (await Promise.all(['#apple', '#google'].map(async (link) => { early.tap(link); return early.sent() })))
  assert.ok(bodies.flat().every((status) => status === 204))
  const { rows } = await pool.query(`select u.user_id from mmp.web_clicks c left join mmp.web_click_users u using (app_id, click_id) where page = '/early' order by c.store`)
  assert.deepEqual(rows, [{ user_id: 'u_2' }, { user_id: null }], 'the App Store only')
})

test('the script and the server make the same token, and it fits Apple\'s limit', async () => {
  const cases: [string, string?][] = [['/'], ['/', 'b'], ['/blog/a-very-long-title-about-kitchens', 'long-version-name'],
    ['/%E5%8E%A8%E6%88%BF', '红色'], ['/a b', 'A/B'], ['/UPPER', 'X']]
  for (const [path, version] of cases) {
    const { openmmp, window, sent } = visit(`https://example.com${path}`, { attributes: version ? `data-version="${version}"` : '' })
    const token = new URL(openmmp.link('https://apps.apple.com/app/id123')).searchParams.get('ct')!
    assert.equal(token, campaignToken(window.location.pathname, version))
    assert.match(token, /^[a-z0-9-]{8,30}$/)
    await sent()
  }
  assert.notEqual(campaignToken('/blog/a-very-long-title-about-kitchens-1'), campaignToken('/blog/a-very-long-title-about-kitchens-2'))
})

test('traffic sources', () => {
  const from = (referrer_host?: string, utm = {}, ad = false) => trafficSource({ host: 'www.example.com', referrer_host, utm, ad })
  assert.equal(from(), 'direct')
  assert.equal(from('www.google.co.uk'), 'search')
  assert.equal(from('www.google.com', {}, true), 'paid')
  assert.equal(from('www.google.com', { utm_medium: 'cpc' }), 'paid')
  assert.equal(from('gemini.google.com'), 'ai_assistant')
  assert.equal(from(undefined, { utm_source: 'chatgpt.com' }), 'ai_assistant')
  assert.equal(from(undefined, { utm_source: 'Instagram' }), 'social')
  assert.equal(from(undefined, { utm_source: 'google' }), 'campaign')
  assert.equal(from('t.co'), 'social')
  assert.equal(from('example.com'), 'internal')
  assert.equal(from('blog.example.com'), 'internal')
  assert.equal(from('notexample.com'), 'referral')
  assert.equal(from(undefined, { utm_medium: 'email', utm_source: 'may' }), 'email')
  assert.equal(from(undefined, { utm_source: 'partner' }), 'campaign')
})

test('bad messages are refused, crawlers are ignored', async () => {
  const view = { id: randomUUID(), page: '/bad', host: 'example.com' }
  assert.equal((await post('{')).status, 400)
  assert.equal((await post({ key: ios.sdkKey, view: { ...view, page: '/bad?email=a@b.c' } })).status, 400)
  assert.equal((await post({ key: ios.sdkKey, view: { ...view, page: '/bad\0' } })).status, 400)
  assert.equal((await post({ key: 'omk_wrong', view })).status, 401)
  assert.equal((await post({ key: ios.sdkKey, view, extra: 'x'.repeat(20_000) })).status, 413)
  assert.equal((await post({ key: ios.sdkKey, view }, 'Mozilla/5.0 (compatible; Googlebot/2.1)')).status, 204)
  assert.deepEqual(await views(ios.appId, '/bad'), [])
})

test('a short link leads to the store and counts once', async () => {
  const open = (path: string, init: RequestInit = {}) => api.request(path, { ...init, headers: { 'user-agent': SAFARI, ...init.headers } })
  const apple = await open(`/r/${ios.appId}?page=newsletter-12&v=b&utm_medium=email`)
  assert.equal(apple.status, 302)
  const token = campaignToken('newsletter-12', 'b')
  assert.equal(apple.headers.get('location'), `https://apps.apple.com/app/id123?pt=99&ct=${token}&mt=8`)
  await open(`/r/${ios.appId}?page=newsletter-12&v=b`, { method: 'HEAD' })
  await open(`/r/${ios.appId}?page=newsletter-12&v=b`, { headers: { 'user-agent': 'Slackbot 1.0' } })
  const stored = await clicks(ios.appId, 'newsletter-12')
  assert.deepEqual(stored.map((click) => [click.source, click.campaign_token]), [['email', token]])

  const google = new URL((await open(`/r/${android.appId}?page=qr&utm_source=poster`)).headers.get('location')!)
  const referrer = new URLSearchParams(google.searchParams.get('referrer')!)
  assert.equal(google.searchParams.get('id'), 'com.example.app')
  assert.equal(referrer.get('utm_source'), 'poster')
  assert.equal(referrer.get('openmmp_click'), (await clicks(android.appId, 'qr'))[0].click_id)
})

test('a short link still reaches the store when it is malformed or the address is busy', async () => {
  const bad = await api.request(`/r/${ios.appId}?page=a%3Fb`, { headers: { 'user-agent': SAFARI } })
  assert.equal(bad.headers.get('location'), 'https://apps.apple.com/app/id123')
  const busy = createApi(pool, { clientIp: () => 'busy', requestsPerMinute: 0 })
  assert.equal((await busy.request(`/r/${ios.appId}?page=busy`, { headers: { 'user-agent': SAFARI } })).status, 302)
  assert.deepEqual(await clicks(ios.appId, 'busy'), [])
  assert.equal((await api.request(`/r/${randomUUID()}`)).status, 404)
  assert.equal((await api.request('/r/nonsense')).status, 404)
})
