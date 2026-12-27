# openMMP

Open-source attribution for mobile apps: see which traffic makes money. Ads, search, social and your own website, down to the page and page version, followed from install to revenue. Every number comes with its receipt, in a database you own.

Website: [openmmp.io](https://openmmp.io)

> **Status: early development.** Nothing here is ready for production yet. The first milestone is running openMMP inside one live app. Follow the [milestones](../../milestones) to see where things stand.

## Why

Mobile measurement tools are priced per attributed install, so the bill grows with every campaign that works. Raw data is often gated or kept for a limited time, and the dashboards are built for large acquisition teams.

openMMP takes a different approach:

- **Your website is a channel.** A small web script tags app-store links, so you can see which page, and which version of it, brings in paying users.
- **Receipts.** Every install shows the evidence considered, what was rejected, and which rule decided.
- **Replay.** Attribution rules are a file in your repo. Change one and see what would move before you apply it.
- **Honest unknowns.** When no source can say where an install came from, it is reported as unknown, not organic.
- **Built for agents.** Read-only SQL over MCP, an integration check an agent can run until it passes, and changes that always wait for a person.
- **Flat, predictable cost.** Self-host for free, or use a hosted cloud with flat tiers (planned).
- **Your data, your database.** Every install, event and postback lands in a schema you can query and export.
- **Revenue first.** Subscriptions, one-off purchases and ad revenue are joined to the campaign that drove the install.

## What it will do

| Area | Plan |
|---|---|
| Web-to-app | Page, page version and traffic source to install and revenue. Per install on Android; on iOS, exact where the user signs in or taps to continue, and Apple's per-link totals otherwise |
| Attribution | Apple Ads (AdServices), Google Ads, Meta on Android (install referrer), Unity Ads |
| iOS privacy frameworks | SKAdNetwork and AdAttributionKit postback collection and decoding |
| Revenue | Generic purchase events, RevenueCat webhooks, ad revenue |
| Spend | Cost connectors per network, return on ad spend by campaign |
| Links | Deep links and deferred deep links |
| Conversions out | Send events back to ad networks so campaigns can optimise |
| Access | Open schema, raw export, MCP server for questions in plain language |
| SDKs | Flutter first, then native iOS and Android, React Native, Unity |

## What it will not do

- Device fingerprinting, including matching web visits to installs by IP address and browser details. Apple's developer agreement prohibits it.
- Pretend every network is equal. Some networks share install-level data only with approved partners. Where that applies, openMMP reports the network's own totals alongside Apple's postbacks and says so.

## Roadmap

1. **Milestone 1: first production app.** Website-to-app attribution, Flutter SDK, Apple Ads and Android referrer attribution, Apple postbacks, RevenueCat revenue, receipts, replay and MCP, running in a live subscription app. See the [v1 plan](docs/v1-plan.md).
2. **Milestone 2: public alpha.** One-command self-hosting, cost connectors, deep links, a migration path from AppsFlyer, documentation.
3. **Milestone 3: hosted cloud.** Accounts, billing, managed network connections.

Details live in the [issues](../../issues) and [milestones](../../milestones).

## Repository layout

```
server/            Ingest API, job queue, database migrations
packages/engine/   Decides where an install came from, with a receipt
edge/              Passes Apple's postbacks from a domain to the server
scripts/           Development helpers
docs/              v1 plan, development guide, milestone and resources
site/              Landing page for openmmp.io
```

To put it on a server, see [deployment](docs/deploy.md). To change it, see the [development guide](docs/development.md). To track a website, see [website tracking](docs/web.md). An early [Flutter SDK](sdks/flutter/README.md) recognises Apple Ads, website visitors, links, Google Ads and Meta ads, [RevenueCat](docs/revenue.md) adds purchases, and [the report](docs/report.md) shows which of them made money. [Apple's postbacks](docs/postbacks.md) count iOS installs from other ad networks. [Doctor](docs/doctor.md) says what is connected and what is missing. [Change the rules](docs/rules.md) after seeing what would move. [Reconcile](docs/reconcile.md) says why a number differs from Apple's or RevenueCat's. [Connect your AI assistant](docs/assistant.md) and just ask.

## Contributing

The project is at an early stage, so the most useful contributions right now are:

- Telling us what you pay for attribution today and which features you actually use.
- Experience with ad-network attribution APIs, especially Google's App Conversion Tracking API and Meta's Conversions API for app events.

Open an [issue](../../issues) to start a conversation.

## Licence

Not chosen yet. The current proposal is AGPL-3.0 for the server and MIT for the SDKs; see the licence issue in the tracker. Until a licence file is added, all rights are reserved.

AppsFlyer is a trademark of its owner. openMMP is not affiliated with or endorsed by AppsFlyer.
