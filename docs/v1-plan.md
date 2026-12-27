# openMMP v1: product and implementation plan

Researched December 2026 from public documentation and open-source SDKs. Vendor features are described as their own pages describe them; nothing here was tested inside a vendor's product.

## 1. What v1 is for

**See which traffic makes money**: ads, search, your website, social, and each page and page version on it. openMMP follows installs through to revenue.

**Every number comes with its receipt.** openMMP says where an install came from, shows the evidence, lets you change the rules and see what would have been different, and says "unknown" when nobody can know.

A person or an AI agent should be able to ask *"where should the next $1,000 go, and how sure are you?"* and check the answer.

## 2. Why this and not "open source with MCP"

Self-hosting is a difference in ownership. It does not make anyone's decisions better. "Has an MCP server" is no longer a difference at all:

| Product | AI access described on its pages | Published price |
|---|---|---|
| AppsFlyer | MCP beta with about 31 tools, nearly all read-only; agents that report, alert and, in a closed beta, change Apple Ads bids on approval | $0.07 per conversion after 12,000 free |
| Singular | Chat with your data through common LLMs | $0.05 per conversion after 15,000 free |
| Tenjin | MCP that reads and writes, with dry runs; agent skills | $0.04 after 2,000 free a month; plans from $200 a month |
| Adapty Attribution | None described | $0.04 per install, free under $5K tracked revenue |
| Linkrunner | MCP on every plan, agent skills, assistant in beta | From $0.012 per install after 25,000 free |
| Airbridge | MCP, coding-agent setup, AI onboarding | From $40 a month |
| Kochava | MCP that reads and writes | Not on the pages read |
| Branch | In-product assistant | Not published |

Price is contested too, so "cheaper than AppsFlyer" cannot be the whole pitch.

What we did not find described on any page we read:

| Gap | Why it matters | What openMMP does |
|---|---|---|
| Why a given install was credited, including what was rejected | Nobody can check a number they can't take apart | **Receipts** |
| Changing the rules and recomputing history | A lookback window is a guess; you should see what the guess costs | **Replay** |
| A systematic answer to "why don't these numbers match?" (Linkrunner shows an illustrative example) | The most common complaint about attribution | **Reconcile** |
| Proof that an integration works end to end | AppsFlyer reports "detect setup issues" is about a quarter of its agent setups | **Doctor** |
| Open SQL on the raw rows for an agent | Agents reason better from evidence than from fixed reports | **Open query** |

Absence from a page is not proof a product lacks something. The structural point is stronger: receipts and replay need open rules and open raw data, and those are what closed vendors charge for or keep private.

## 3. Five features that set it apart

### Receipts

Each decision stores every signal considered, whether it was accepted, and why.

```json
{
  "outcome": "attributed",
  "winner": { "source": "apple_adservices", "campaign_id": "542370539", "engagement": "click" },
  "considered": [
    { "source": "apple_adservices", "verdict": "accepted", "reason": "click 3.2 days before install, window is 30 days" }
  ],
  "unanswered": [],
  "rules_version": 4,
  "evidence": "deterministic"
}
```

Three outcomes, never two:

- **attributed**: a network or link identified the install.
- **organic**: every source that could have claimed it answered no.
- **unknown**: at least one source could not answer. Example: an iOS install while Meta ads are running, where Meta tells us nothing about individual installs.

`unanswered` lists the running channels that gave no answer, so every "unknown" says why.

Folding "unknown" into "organic" makes paid channels look worse than they are. We show it.

### Replay

Attribution rules live in `openmmp.yaml`, in the customer's own repo, reviewed like code.

```yaml
version: 1
windows:
  click: 7d
  view: 1d
  apple_ads_click: 30d
priority: [click, view]      # then most recent
sources: [apple_adservices, meta_referrer, play_referrer, google_ads_api, web_click]
running_channels: [website, apple_ads from 2026-12-27]   # decides organic versus unknown
```

`npm run rules -- --app <id> --preview < openmmp.yaml` recomputes history beside the live results and prints what would move. Nothing changes until `--activate`. See [rules.md](rules.md). This works because raw signals are append-only and decisions are derived from them.

### Reconcile

For a period, [reconcile](reconcile.md) puts openMMP beside Apple Ads, the App Store and RevenueCat, then sorts the gap into named causes the data proves: reinstall, had the app before the SDK, test build, the rules, day and time zone, not linked to an install, another store. Whatever is left is reported as **unexplained**, with its size and sign, never guessed at. The arithmetic is code; a model may write the summary but never the numbers. Apple's postbacks join in when step 5 stores them.

### Doctor

[Doctor](doctor.md) checks an integration and prints evidence for each step: key accepted, install received, event received, user linked, purchases joined, ad networks and website seen, reports imported. A coding agent runs it until it passes. "Installed" means doctor is green, not that the code compiled.

### Open query over MCP

| Tool | Does | Writes? |
|---|---|---|
| `describe_schema` | Tables, columns and what each number means | No |
| `query` | Read-only SQL on the app's rows; time and row limits | No |
| `explain_install` | The receipt for one install | No |
| `report` | Installs, trials and revenue by campaign, page, version, source or network, with the unknown share | No |
| `reconcile` | The gap between sources, by cause | No |
| `replay_preview` | What a rule change would move | No |
| `run_doctor` | Integration status with evidence | No |
| `propose_change` | Files a rule change with its preview | Proposal only |

`report`, `explain_install`, `query` and `describe_schema` came with step 11, `run_doctor` with step 10, `replay_preview` with step 12, `reconcile` with step 13.

Approval happens in the CLI or by merging the config change, never through MCP, so an agent cannot approve its own proposal. Event properties and campaign names come from outside and are returned as data, marked untrusted, because they can carry instructions aimed at an agent.

Ships with one prompt, **weekly brief**: what changed, what to scale, hold or stop, how strong the evidence is, and whether last week's advice worked. AppsFlyer reports a weekly performance report is the most common agent its customers set up, so this is the proven habit to start from.

## 4. Web-to-app attribution

Paid ads are one source of installs. For many apps the larger one is their own website: blog posts, landing pages, SEO and answers from AI assistants. Those teams can't see which page, or which version of a page, brings in paying users. openMMP treats the website as a channel with the same receipts as an ad network.

### The question it answers

*Which page, and which version of it, produced the most app revenue in the last 30 days?* The answer comes with how many installs were measured individually, how many are known only as Apple totals, and how many are unknown.

### Pieces

- **Web script.** A small first-party script (a few KB, no third-party cookies). On each page view it records page, page version, traffic source (referrer and `utm_*`) and landing time. When someone taps an app-store link it creates a **click ID** and adds it to the link. The site decides versions; the script only records them.
- **Click endpoint.** Stores each click: page, version, source, store and time. It can also redirect a short link so plain links in emails and social posts get a click ID too.
- **SDK.** On first open it reads whatever click evidence the platform gives (below) and sends it as a `web_click` signal. The decision engine treats it like any other source, so web installs get receipts and replay as well.
- **Report.** Clicks, installs, trials and revenue by page, version and source, with the measured, totals-only and unknown shares kept separate.

### Android: per install

The Play Store link carries the click ID in `referrer=`, and the Play install referrer returns it on first open. Exact, no permission needed. It covers a click up to 90 days before install, the referrer's limit.

### iOS: several methods, none of them fingerprinting

The App Store passes nothing from a web page into the app. Some tools match first opens to recent web visits by IP address and browser details. **openMMP will not.** Apple's developer agreement says apps may not "derive data from a device for the purpose of uniquely identifying it", lists browser configuration and network connection as examples, and allows no exception for tracking consent. Apps using such SDKs can be rejected. That is a risk to every customer's app.

What works instead. **Decided: v1 ships all of these** (Apple's totals, account link, paste to continue, and a custom product page per version):

| Method | How | Coverage | Exact? |
|---|---|---|---|
| **App Store campaign tokens** | The web script puts a short code for the page and version in the `ct=` token Apple already supports, which holds 30 characters. Apple reports downloads, sales and subscriptions per token. openMMP imports downloads and sales, and looks the code up | All iOS installs from the site, as totals | Totals only. Apple counts first downloads within 24 hours of the click, leaves out rows with fewer than 5 users and adds a little noise. Needs the account's provider token (`pt=`) |
| **Account link** | The visitor signs in on the website, then in the app with the same account | Visitors who sign in on the web | Yes |
| **Paste to continue** | The tapped link copies a link to the page; on first open the app offers a "Continue where you left off" button using Apple's paste control | Visitors who tap it | Yes, with the user's own tap |
| **Custom product page per version** | Each tested page version links to its own App Store custom product page | Up to 70 versions | Totals per page from Apple. Apple also allows a deep link per page on iOS 18; whether it reaches a fresh install is unconfirmed |
| **Universal link for returning visitors** | If the app is already installed, the link opens it with the click ID | Re-engagement only | Yes |

The report joins these honestly: the exact methods give per-install receipts and revenue; Apple's campaign totals give the full count per page; the difference is shown as "known only in total". If a modelled split of that difference is ever added, it will be labelled modelled and kept out of per-install data.

### What Apple's totals give without any SDK

Because the campaign-token method needs only the web script and Apple's reports, a site can see downloads and revenue by page version on iOS before the app ships the SDK. That is the quickest useful step for the first app.

### Privacy

- The web script stores a first-party ID only after the visitor accepts analytics where consent is required.
- Click IDs are random and carry no personal data.
- First-party linking of your own site and your own app is not "tracking" by Apple's definition, which covers other companies' apps, sites and data. That is our reading, not an Apple statement, so it goes into the privacy review (#13).

## 5. What we learned from existing SDKs

Read: parts of Adjust's iOS and Android SDKs, the AppsFlyer Flutter plugin and OpenAttribution's layout. AppsFlyer's native SDK is closed, so only its plugin surface was read. We take ideas, not code.

| What they do | What openMMP does |
|---|---|
| AppsFlyer's Flutter class exposes nearly 80 public methods | About eight. Everything else is configuration |
| AppsFlyer separates `init` from `start`, so consent can come first | Same |
| Adjust queues every request on disk and sends in order | Same. An install is never lost to a bad connection |
| Adjust retries with randomised exponential backoff, up to 24 hours | Same shape |
| Adjust can wait for the tracking prompt before its first send | No need: nothing in v1 depends on the answer |
| Adjust re-checks AdServices when tracking permission changes | No: Apple no longer documents any difference |
| Adjust reads Meta's own referrer from Facebook, Instagram and Facebook Lite, as well as Google Play's | Both. Meta's also covers view-through and later-session clicks, which Google Play's does not |
| Adjust reads Huawei, Samsung, Xiaomi and Vivo store referrers | Not in v1 |
| SDKs offer email, phone, name, IMEI and Android ID setters | Never collected |
| SDKs read the advertising identifier | Not in v1, see [privacy](#privacy) |
| OpenAttribution uses ClickHouse, a Kafka client and several services | One process and Postgres |

### Flutter API

```dart
await OpenMMP.init(
  sdkKey: 'omk_...',
  endpoint: Uri.parse('https://in.example.com'),
);
await OpenMMP.start();

OpenMMP.setUserId(uid);          // same ID RevenueCat uses
OpenMMP.track('design_created', {'room': 'kitchen'});
OpenMMP.setConsent(analytics: true);
OpenMMP.updateAppleConversion(20, AppleCoarseValue.medium);
final a = await OpenMMP.getAttribution();
await OpenMMP.deleteMyData();
```

Still to come: consent for sending data to ad platforms (18).

Rules the SDK keeps:

- Never crashes or blocks the host app. Every public call catches its own errors.
- Never shows the tracking prompt. It only reads the status.
- Install ID is a random UUID. iOS also keeps a marker in the Keychain, which survives deletion, so a reinstall is recognised. Android has no equivalent, so `is_reinstall` is null there.
- Session: foreground after 30 minutes away.
- Existing users: the phone's own install date is sent too, because everyone who had the app before the SDK opens it "for the first time" after the update. Reports must leave them out (step 16).
- Files are kept out of backups, so a backup restored on a second phone doesn't copy the install ID.
- Queue: a plain file, one item per line, so the SDK needs no other package. In order, 1,000 items at most. Oldest events drop first; the install never drops.
- The SDK key is write-only and can be extracted from any app, so the server treats everything it sends as a claim: rate limits, schema checks and a `test` environment. Signed requests come later.
- Debug mode prints every payload, so anyone can see exactly what leaves the phone.

Native code is Swift and Kotlin under a thin Dart layer, so standalone SDKs can be split out in M2.

## 6. How each source works

| Source | Flow | Details that bite |
|---|---|---|
| Apple Ads | SDK gets a token, server posts it to Apple | Token lasts 24 hours. 404 can mean "too soon", so the server asks again, for up to a day. Clicks up to 30 days, views within 24 hours. An undated match counts only if our window is at least as long as Apple's. Phones in developer mode get a made-up match, which is ignored. Ad groups that target by age or gender are always answered "no" |
| Google Play referrer | SDK reads it once on first launch | Available for 90 days. Holds `gclid` and `utm_*` |
| Meta referrer | SDK reads Meta's providers; server decrypts | AES-256-GCM with the app's key. `is_ct` 1 is a click, 0 a view. The key never ships in the app |
| Website and links | Click ID from the web script | Per install on Android; on iOS see section 4 |
| Google Ads API | Server asks Google per event | Needs a developer token Google must approve |
| Apple postbacks | Apple posts to our domain | See below |
| RevenueCat | Webhook, joined on user ID | Delivered at least once, so dedupe on event `id`. Five retries over about 80 minutes. Needs RevenueCat's Pro plan. Check `aliases` as well as the current ID |

### Apple postbacks have a domain constraint

Apple ignores subdomains. Whatever is configured, it posts to the **registrable domain**:

```
https://openmmp.io/.well-known/skadnetwork/report-attribution/
https://openmmp.io/.well-known/appattribution/report-attribution/
```

So the domain that serves the landing page must also answer these two paths. `api.openmmp.io` will never receive one. Consequences:

- A small Worker on openmmp.io forwards these paths to the server and returns the server's status. Apple retries up to nine times over nine days without a 200, so a short outage loses nothing. Never return 200 before the postback is stored.
- Hosted customers share the domain; the app ID in the postback says whose it is.
- An app can name only one domain. Anyone moving from another tool has to switch it or have it forwarded.
- Verify every signature. SKAdNetwork signs joined fields with P-256; AdAttributionKit sends a JWS with a key ID. Dedupe on transaction or postback ID.
- Only one SDK may set conversion values. Adding openMMP next to another one needs a decision about which is in charge.

Postbacks are anonymous. They are reported next to per-install results and never added to them.

## 7. Architecture

```
 app ── SDK ──────────────► server ──► Postgres
 Apple ► openmmp.io Worker ─►  │          ▲
 RevenueCat ───────────────►   │          │
                               ├─ jobs ───┤  token exchange, decrypt, decide, replay
                               └─ MCP ────┘  read-only role
 CLI ──► server
```

- **TypeScript on Node** for server, MCP and CLI: one language, and the official MCP SDK.
- **Postgres only.** It is also the job queue. No Redis, Kafka or ClickHouse in v1. `events` gets partitioned by month when volume calls for it; a column store is an M3 question, decided by measurement.
- **One container plus Postgres.** The same image self-hosts and runs the cloud.
- **Facts and decisions are separate.** Facts are append-only; decisions can be dropped and rebuilt.
- **The decision engine is a pure function** of signals and rules: no clock, no network. That makes replay exact and testing easy.
- **No model in the attribution path.** Models read results and draft proposals. Every number comes from code.
- **Tenant isolation** uses Postgres row-level security from the first migration, because `query` accepts SQL. Each app has its own read-only database login, and the login's name decides what it sees. A session setting would not do: SQL can change settings.

Tables: [server/migrations](../server/migrations/).

```
server/            ingest, jobs, MCP, and the commands: doctor, report, rules
packages/engine/   decision function
packages/web/      website script
sdks/flutter/      Dart, Swift, Kotlin
skills/            agent skill for installing and checking
edge/              Worker for openmmp.io
site/  docs/
```

### Endpoints

| Method and path | Caller | Auth |
|---|---|---|
| `POST /v1/batch` | SDK | SDK key |
| `GET /v1/installs/{id}/attribution` | SDK | SDK key and install ID |
| `DELETE /v1/installs/{id}` | SDK | SDK key and install ID |
| `POST /v1/webhooks/revenuecat/{app}` | RevenueCat | Its own key in the Authorization header |
| `POST /.well-known/skadnetwork/report-attribution/`, `/.well-known/appattribution/report-attribution/` | Apple, through the edge Worker | Apple's signature |
| `POST /v1/web` | Web script | SDK key, in the body |
| `GET /r/{app}` | Short links | None; leads only to the app's own store page |
| `POST /mcp` | AI clients | One key per app in M1, OAuth in M3 |

`/v1/batch` accepts up to 100 items, dedupes on client IDs and answers per item, so one bad event does not block the rest.

### Privacy

- Country comes from the IP address; the address is not stored.
- No advertising identifiers (Apple's IDFA, Google's advertising ID). None of the v1 sources needs one, and without them the SDK adds no tracking prompt. Step 18 sends events to Meta without one. If that matches too few people, the identifier can return as a setting that is off by default, collected only with permission, kept in its own table and deleted after 90 days.
- No fingerprinting and no probabilistic matching.
- Deleting an install removes its identifiers, events, signals and decisions. Revenue records stay without a link to the device, which needs a legal check before M2.

## 8. Build order

Each step is one pull request that can be reviewed alone. Sizes are rough: S about a day, M two to three days, L about a week, for one person working with a coding agent.

| # | Pull request | Size | Done when |
|---|---|---|---|
| 1 | Repo scaffold, CI, local Postgres | S | Tests run on every pull request |
| 2 | Schema, migrations, row-level security | M | A test proves app A cannot read app B |
| 3 | Decision engine with receipts | M | Table-driven tests cover every rule, tie and outcome |
| 4 | Ingest API and job queue | M | Same batch sent twice stores once; jobs survive a restart |
| 5 | Edge Worker and Apple postbacks | M | Apple's development postback is verified and stored; a forged one is marked invalid |
| 6 | Flutter SDK: queue, install, sessions, events | L | Airplane-mode install arrives after reconnecting, on real iOS and Android phones |
| 7 | Apple Ads source | S | A real token gets an answer from Apple and a receipt |
| 8 | Play and Meta referrers | M | `utm_*` install shows its page; Meta sample decrypts |
| 9 | RevenueCat webhooks | S | Trial, renewal and refund land on the right install |
| 10 | CLI `doctor` and the agent skill | M | An agent given only the skill gets a fresh Flutter app to green |
| 11 | MCP server | M | Every tool answers; write attempts and cross-app reads fail |
| 12 | `replay` | S | Preview matches a full recompute exactly |
| 13 | `reconcile` with Apple Ads, App Store and RevenueCat totals | M | Seeded gaps are sorted into the right causes |
| 14 | Web script, click endpoint and Apple campaign-token import | M | Revenue by page version from Apple's totals, before any app release |
| 15 | Web click signals in the SDK on iOS: paste, account link (Android's referrer came with 8) | M | A click by paste on iOS produces a receipt |
| 16 | Report by page, version and source | S | Measured, totals-only and unknown shares add up to Apple's count |
| 17 | First app, two weeks live | — | Exit test below |
| 18 | Google Ads source, Meta event send-back | M | Starts when Google approves and Meta campaigns run |

Steps 3 and 4 can run side by side after 2. Steps 7, 8 and 9 can run side by side after 6. Step 14 needs only the schema and the server, so it can start right after step 4. Roughly seven to nine weeks to step 16, then two weeks live.

**First useful moment: step 14.** The first app sees revenue by page version from Apple's totals before the SDK ships. Step 9 adds per-install revenue.

## 9. Exit test for M1

Two weeks of live traffic in the first app:

- Installs received are within 5% of first opens in an independent analytics tool.
- Apple Ads results agree with RevenueCat's own Apple Ads attribution on at least 95% of installs both saw, and every mismatch has a receipt.
- RevenueCat revenue matches within 1%, with the share that cannot be linked to an install stated.
- Crash-free rate does not move.
- Revenue by page version is available for the website, and the measured share on iOS is stated.
- At least one real budget or content decision was made from openMMP, and written down.

### Paid test

Ad-network rows are proven with a small, capped test, not assumed. The goal is to check measurement, not to grow the app.

| Order | Campaign | Proves | Installs needed | Budget cap |
|---|---|---|---|---|
| 1 | Website to both stores, no ads | Android `utm_*` per install; what iOS cannot show | Whatever the site brings | $0 |
| 2 | Apple Ads, search results, one country | Token exchange, campaign and keyword, receipts, agreement with RevenueCat | About 150 | $500 |
| 3 | Meta app installs, Android only | Referrer decryption, clicks and views | About 50 | $250 |
| 4 | Google App campaign, Android | `gclid` at first; campaign detail once the token is approved | About 50 | Set when the token arrives |

The caps assume $3 to $5 per install. Published 2025 Apple Ads averages run from about $1 to $3 depending on source and category, and one app can be far from its category's average. Stop at the cap or the install count, whichever comes first.

Rules for the test:

- **Start only after the release with the SDK is live in the stores** and `doctor` is green in production. Installs bought earlier can't be measured.
- **No age or gender targeting in Apple Ads.** Apple answers `attribution: false` for those campaigns, which would look like a bug.
- **Two Apple Ads campaigns, brand and non-brand.** People searching the app's name would often have installed anyway, so the two must not be averaged.
- **One network at a time for the first few days,** so a fault has one possible cause.
- **Update `running_channels` the day a campaign starts.** Give it [its first day](rules.md#when-a-campaign-starts-or-ends). It decides organic versus unknown.

A network that misses its install count is marked unproven. It is not counted as passed.

## 10. Not in v1

Dashboard, deferred deep links beyond carrying a click ID, an A/B testing tool (the site picks versions; openMMP measures them), advertising identifiers, modelled matching, cost connectors, audiences, fraud scoring, other SDKs, accounts, billing, automatic budget changes.

Budget changes come later on purpose: an agent should earn that by having its past advice checked first. Proposals and the weekly brief start that record.

## 11. Risks and open questions

| Risk | Plan |
|---|---|
| A vendor adds "explain this install" | Likely in some form. Open rules, replay and raw SQL are harder to copy than a summary |
| Mostly "unknown" on iOS | True for everyone. Say it plainly and show how Apple's totals narrow it |
| SQL through MCP leaks or overloads | Read-only role, row-level security, time and row limits, tests that try to break out |
| SDK key abuse | Rate limits and anomaly flags now, signing later |
| iOS web installs are mostly totals-only | Expected. Push the exact methods (account link, paste) where they fit, and show the split rather than hide it |
| Page versions get too little traffic to compare | The report says when a difference is within noise, and how many more installs would settle it |
| Google refuses a developer token | `gclid` still shows that an Android install came from a Google ad, though not which campaign |

To confirm while building:

- Whether one conversion-value call covers both Apple frameworks. Answered: Apple mirrors a SKAdNetwork call without its coarse value, so the SDK calls both.
- Whether Firebase Analytics registers with SKAdNetwork by itself, which would conflict. Answered: [it does](https://support.google.com/analytics/answer/13167628). So openMMP registers only when the app asks for it.
- The exact string format of Meta's referrer, which its docs leave undefined.
- Whether Apple reports tokens that were never created in App Store Connect. Its help describes creating them there first. Answered from its documentation: the detailed Downloads, Purchases and Subscription reports carry the token, complete within two to three days.
- Whether a custom product page's deep link reaches the app on a first install.
- Whether checking the pasteboard for a code, before the user taps, triggers Apple's paste prompt. Answered: [no](https://developer.apple.com/documentation/uikit/uipasteboard), as long as only the kind of content is asked for.

## Sources

- AppsFlyer: [attribution model](https://support.appsflyer.com/hc/en-us/articles/207447053), [MCP](https://support.appsflyer.com/hc/en-us/articles/36349070304785--Closed-Beta-MCP), [AI usage report](https://www.appsflyer.com/resources/reports/ai-usage-report-2026/), [agents](https://www.appsflyer.com/products/agentic-ai), [pricing](https://www.appsflyer.com/pricing/)
- [Singular pricing](https://www.singular.net/pricing/), [Tenjin pricing](https://tenjin.com/pricing/), [Tenjin MCP](https://tenjin.com/mcp-server/), [Airbridge pricing](https://www.airbridge.io/pricing), [Airbridge MCP](https://help.airbridge.io/en/guides/mcp), [Kochava MCP](https://www.kochava.com/product/kochava-mcp-server/), [Linkrunner](https://www.linkrunner.io/), [Linkrunner AI](https://www.linkrunner.io/ai), [Branch pricing](https://www.branch.io/pricing/), [Adapty Attribution](https://adapty.io/attribution/)
- Apple: [user privacy and data use](https://developer.apple.com/app-store/user-privacy-and-data-use/), [campaign links](https://developer.apple.com/help/app-store-connect/view-app-analytics/manage-campaigns), [custom product pages](https://developer.apple.com/app-store/custom-product-pages/), [ad attribution](https://developer.apple.com/app-store/ad-attribution/)
- [Branch NativeLink (pasteboard-based deferred linking)](https://help.branch.io/developers-hub/docs/ios-advanced-features)
- Apple Ads cost averages: [MobileAction 2026 benchmark report](https://www.mobileaction.co/report/apple-ads-2026-benchmark-report/cpa-search-results-ads/), [Adapty on variation within a category](https://adapty.io/blog/apple-ads-benchmarks-by-niche/)
- SDK source: [Adjust iOS](https://github.com/adjust/ios_sdk), [Adjust Android](https://github.com/adjust/android_sdk), [AppsFlyer Flutter plugin](https://github.com/AppsFlyerSDK/appsflyer-flutter-plugin), [OpenAttribution](https://github.com/OpenAttribution/open-attribution)
- Platform documentation: [RESOURCES.md](RESOURCES.md)
