// openMMP web script. Records page views and taps on app store links.
// Sets no cookies. IDs only after consent. Setup: docs/web.md
(function () {
  'use strict'
  var script = document.currentScript
  if (!script || window.openmmp) return
  var config = script.dataset
  var endpoint = (config.endpoint || new URL(script.src).origin) + '/v1/web'
  var VISITOR = 'openmmp_visitor'
  var UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']
  var query = new URLSearchParams(location.search)
  var first = true
  var consented = config.consent === 'granted'
  var userId = config.user
  var view

  function uuid() {
    var b = crypto.getRandomValues(new Uint8Array(16))
    b[6] = (b[6] & 15) | 64
    b[8] = (b[8] & 63) | 128
    var hex = Array.from(b, function (n) { return (n + 256).toString(16).slice(1) }).join('')
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
  }

  // Storage throws when the browser blocks it. Tracking must never break a page.
  function visitor() {
    if (!consented) return undefined
    try {
      var id = localStorage.getItem(VISITOR) || uuid()
      localStorage.setItem(VISITOR, id)
      return id
    } catch (e) { return undefined }
  }

  // Keep in step with campaignToken() in server/src/web.ts; a test compares them.
  function campaignToken(page, version) {
    var key = page + '\n' + encodeURIComponent(version || '')
    var hash = 0x811c9dc5
    for (var i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
    var slug = function (s, max) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, max).replace(/^-|-$/g, '') }
    var v = slug(version || '', 8)
    return [slug(page, 21 - v.length) || 'home', v, ('000000' + (hash >>> 0).toString(36)).slice(-7)].filter(Boolean).join('-')
  }

  function send(key, click) {
    if (!key) return
    var body = JSON.stringify({ key: key, view: view, click: click })
    try {
      // Text, not JSON, so the browser needs no extra permission request first.
      // keepalive lets it finish after the visitor has left for the store.
      if ('keepalive' in Request.prototype) {
        fetch(endpoint, { method: 'POST', body: body, keepalive: true, mode: 'no-cors', credentials: 'omit' }).catch(function () {})
      } else navigator.sendBeacon(endpoint, body)
    } catch (e) { /* never break the page */ }
  }
  function sendView() {
    send(config.iosKey)
    send(config.androidKey)
  }

  /** Records a page view. Call it on every route change of a single-page site. */
  function page(options) {
    var utm = {}
    if (first) {
      UTM.forEach(function (name) { if (query.get(name)) utm[name] = query.get(name).slice(0, 200) })
    }
    var referrer = ''
    try { referrer = first ? new URL(document.referrer).hostname : location.hostname } catch (e) { /* direct visit */ }
    view = {
      id: uuid(),
      page: location.pathname.slice(0, 512).replace(/(.)\/+$/, '$1'),
      version: (options && options.version) || (first && config.version) || undefined,
      host: location.hostname,
      referrer_host: referrer || undefined,
      utm: utm,
      // Only that there was an ad click. The ad network's ID is not sent.
      ad: first && ['gclid', 'gbraid', 'wbraid', 'msclkid', 'ttclid'].some(function (name) { return query.has(name) }),
      visitor_id: visitor(),
    }
    first = false
    sendView()
  }

  // The App Store passes nothing on to the app, so where the site asks for it the click
  // travels on the clipboard, as a link back to this page. The app reads it only when the
  // visitor taps Apple's paste button. Browsers allow this only during a tap.
  function copy(clickId) {
    var agent = navigator.userAgent
    // An iPad says it is a Mac, but no Mac has a touch screen.
    var isIos = /iP(hone|ad|od)/.test(agent) || (/Mac/.test(agent) && navigator.maxTouchPoints > 1)
    if (!consented || !('paste' in config) || !isIos) return
    try {
      navigator.clipboard.writeText(location.origin + location.pathname + '?openmmp_click=' + clickId).catch(function () {})
    } catch (e) { /* only pages with https have a clipboard */ }
  }

  /** Returns the store link with tracking added and records the click. Other links come back unchanged. */
  function link(href, cta) {
    var url
    try { url = new URL(href, location.href) } catch (e) { return href }
    var params = url.searchParams
    var apple = /^(apps|itunes)\.apple\.com$/.test(url.hostname) && (/\/id(\d+)/.exec(url.pathname) || [])[1]
    var google = ((url.hostname === 'play.google.com' && url.pathname === '/store/apps/details') || url.protocol === 'market:') && params.get('id')
    if (!(apple && config.iosKey) && !(google && config.androidKey)) return href
    if (!view) page()

    var click = { id: uuid(), store: apple ? 'app_store' : 'play_store', store_id: apple || google, cta: cta ? cta.slice(0, 100) : undefined }
    var token = campaignToken(view.page, view.version)
    if (apple) {
      if (!params.get('pt') && config.appleProvider) params.set('pt', config.appleProvider)
      // Apple ignores a campaign without a provider. One the site set itself is kept.
      if (params.get('pt')) {
        if (!params.get('ct')) params.set('ct', token)
        if (!params.get('mt')) params.set('mt', '8')
        click.campaign_token = params.get('ct')
      }
      if (consented && userId) click.user_id = userId.slice(0, 256)
      copy(click.id)
    } else {
      var referrer = new URLSearchParams(params.get('referrer') || '')
      if (!Array.from(referrer.keys()).length) {
        UTM.forEach(function (name) { if (view.utm[name]) referrer.set(name, view.utm[name]) })
        if (!referrer.get('utm_source')) referrer.set('utm_source', location.hostname)
        if (!referrer.get('utm_campaign')) referrer.set('utm_campaign', token)
      }
      referrer.set('openmmp_click', click.id)
      params.set('referrer', referrer.toString())
    }
    send(apple ? config.iosKey : config.androidKey, click)
    return url.href
  }

  /** consent(true) once the visitor accepts analytics; consent(false) forgets them. */
  function consent(granted) {
    consented = !!granted
    if (!consented) {
      try { localStorage.removeItem(VISITOR) } catch (e) { /* blocked storage holds nothing */ }
      if (view) view.visitor_id = undefined
    } else if (view && !view.visitor_id && (view.visitor_id = visitor())) sendView()
  }

  /** Who is signed in, by the ID your app gives to setUserId; nothing after signing out. Kept in memory, and sent only with taps on App Store links, after consent. */
  function user(id) { userId = id ? String(id) : '' }

  // A second tap must start from the site's own link, not the one we changed.
  var originals = new WeakMap()
  function onClick(event) {
    if (event.type === 'auxclick' && event.button !== 1) return
    var a = event.target && event.target.closest && event.target.closest('a[href]')
    if (!a) return
    try {
      var seen = originals.get(a)
      var original = seen && seen.changed === a.href ? seen.original : a.href
      var changed = link(original, a.dataset.openmmpCta || a.id || a.textContent.trim())
      if (changed === original) return
      a.href = changed
      originals.set(a, { original: original, changed: a.href })
    } catch (e) { /* never break the link */ }
  }
  document.addEventListener('click', onClick, true)
  document.addEventListener('auxclick', onClick, true)

  window.openmmp = { page: page, link: link, consent: consent, user: user }

  function start() { if (!view && !('manual' in config)) page() }
  // A page the browser loads ahead of time may never be seen.
  if (document.prerendering) document.addEventListener('prerenderingchange', start, { once: true })
  else start()
})()
