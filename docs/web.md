# Tracking your website

Shows which page, and which version of it, sends people to your app, and what Apple says they downloaded and spent. It needs no app release.

## 1. Register the apps

Register each app as in [development.md](development.md). For iOS add your Apple provider token:

```bash
npm run create-app -w @openmmp/server -- --name "My app" --platform ios --store-id 123456789 --apple-provider 1234567
```

To find the provider token, open App Store Connect, go to Analytics, Acquisition, Campaigns, and create any campaign link. It is the `pt=` number. It is the same for all your apps. **Without it Apple ignores campaigns.**

## 2. Add the script

```html
<script async src="https://YOUR-SERVER/openmmp.js"
  data-ios-key="omk_..." data-android-key="omk_..."
  data-apple-provider="1234567" data-version="hero-b"></script>
```

Leave out the key of a store you are not in. Keys are public and can be seen by anyone, as they can in the app.

| Attribute | Meaning |
|---|---|
| `data-version` | The version of this page, if you are testing several. Any text |
| `data-consent="granted"` | The visitor has already accepted analytics |
| `data-paste` | On iPhones and iPads, copy a link that the app can recognise the visitor by. See [part 5](#5-recognise-single-visitors-on-iphone) |
| `data-user` | Who is signed in. See part 5 |
| `data-manual` | Do not record the first view; you call `openmmp.page()` yourself |
| `data-endpoint` | Server address, if you host the script file elsewhere |
| `data-openmmp-cta` | On a store link: a name for the button. Otherwise its `id` or text is used |

Ordinary links to the App Store and Google Play are picked up by themselves. From code:

```js
openmmp.page({ version: 'b' })        // on each route change of a single-page site
location.href = openmmp.link(url)     // when a button opens the store without a link
openmmp.consent(true)                 // the visitor accepted; consent(false) forgets them
openmmp.user(id)                      // who is signed in, see part 5
```

If your site has a content security policy, allow your server in `script-src` and `connect-src`.

## 3. Links in email, posts and QR codes

`https://YOUR-SERVER/r/<app id>?page=newsletter-12&v=b` goes to the store and records the click. `page` is any name you choose. `v`, `cta` and `utm_*` are optional.

## 4. Import Apple's numbers

Make a team API key in App Store Connect under Users and Access, Integrations. Starting the reports needs the **Admin** role, once. After that, use a key with the **Sales and Reports** role.

Start the reports once:

```bash
export APPLE_KEY_ID=... APPLE_ISSUER_ID=... APPLE_KEY_FILE=/path/to/AuthKey.p8
npm run apple-reports -w @openmmp/server -- --app <app id> --start
```

The first ones take Apple one to two days. Then give the [server](deploy.md#apples-numbers) the second key, and it imports new reports every six hours. Apple keeps each report for 35 days, so a server that was down catches up. The same command without `--start` imports straight away and prints the latest months.

If the Sales key may not look up the request, the server's log says so. Pass the ID that `--start` printed to the command as `--request`, and run it daily instead.

The results are in `mmp.web_page_totals`: clicks, installs, purchases, sales and proceeds by page version, for each day, week and month. Apple's daily totals for the whole app, without noise or hidden rows, are imported too, for [comparing](reconcile.md).

## 5. Recognise single visitors on iPhone

Apple's numbers are totals. To follow one visitor into the app, with a [receipt](v1-plan.md#receipts) and revenue, there are two exact ways. Both are off until you turn them on, need the [SDK](../sdks/flutter/README.md#website-visitors-on-ios) in the app, and work only after consent: `data-consent="granted"` or `openmmp.consent(true)`.

**A link to paste.** Add `data-paste` to the script. When a visitor on an iPhone or iPad taps your App Store link, the script copies a link back to the page they are on, without its query:

```
https://example.com/pricing?openmmp_click=0b5e9c1e-6a53-4c0e-9d0f-2f1f6a1c7b11
```

On first open, the app can show Apple's paste button beside "Continue where you left off". Only the visitor's tap on it gives the app the link. Pasted anywhere else, it is just a link to your page.

- **It replaces whatever the visitor had copied.** Say near the button that a link is copied.
- The page must use `https`.
- [Short links](#3-links-in-email-posts-and-qr-codes) cannot copy anything.

**The same account.** If people can sign in on your website and in the app, tell the script who it is, with the same ID the app gives to `setUserId`. Either put `data-user="u_123"` on the script, or, once it has loaded:

```js
openmmp.user('u_123')   // on every page; openmmp.user() after signing out
```

The ID is kept with the taps on App Store links, nothing else. When someone signs in in the app with that ID, their last tap before the install counts, on a computer too. They can sign in much later: the receipt then changes from unknown to attributed. What must fit in the [window](rules.md) is the time from the tap to the first open.

- **Only the user's first install counts.** Someone who already had the app, on this phone or on another that openMMP has seen, was not brought by the tap.
- **Use IDs that nobody can guess, never email addresses.** Your key is public, so a stranger could send taps for an ID they know and credit that person's install to the wrong page. They cannot look up what someone did: the server does not tell the app about matches by user ID. Only you see them, in the report.

Everyone else stays in Apple's totals. Do not expect most visitors to paste or sign in.

## Reading the numbers

- **Empty is not zero.** Apple leaves out rows with fewer than 5 users. Daily rows are split by device, country and more, so a small app's daily numbers are often empty.
- **Use the month.** For the same reason, days do not add up to the week or month. Never add them together.
- **Small numbers are fuzzy.** Apple adds noise, usually within 4 of the true count per row.
- **Installs are first downloads within 24 hours of the click.** Later ones are not counted.
- **All days are UTC,** in App Analytics too.
- **Android installs are exact.** The click ID travels through Google Play, and the [SDK](../sdks/flutter/README.md) reads it on first open. See [the report](report.md).

## What is collected

The path of the page without its query, the page version, the referring site's name, `utm_*` values, whether the visit came from an ad click, and the time. Not the IP address, browser details or the full referring address. No cookies. A random visitor ID is stored in the browser only after consent.

If you say who is signed in, the user ID is kept with that person's taps on App Store links. [Assistants](assistant.md) cannot read that list. After 90 days an ID is deleted, with the next tap on any store link. Deleting an install from the app deletes its user's IDs here too. For someone who never had the app:

```bash
docker compose exec -T postgres psql -U openmmp -c "delete from mmp.web_click_users where user_id = 'u_123'"
```

Keep personal data out of page paths, versions and `utm_*` values. They are stored as sent.
