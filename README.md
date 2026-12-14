# openMMP

Open-source mobile attribution. An alternative to AppsFlyer for teams that want to know which ads bring in paying users without paying per install, and with the data in a database they own.

Website: [openmmp.io](https://openmmp.io)

> **Status: early development.** Nothing here is ready for production yet. The first milestone is running openMMP inside one live app. Follow the [milestones](../../milestones) to see where things stand.

## Why

Mobile measurement tools are priced per attributed install, so the bill grows with every campaign that works. Raw data is often gated or kept for a limited time, and the dashboards are built for large acquisition teams.

openMMP takes a different approach:

- **Flat, predictable cost.** Self-host for free, or use a hosted cloud with flat tiers (planned).
- **Your data, your database.** Every install, event and postback lands in a schema you can query and export.
- **Revenue first.** Subscriptions, one-off purchases and ad revenue are joined to the campaign that drove the install.
- **Set up by an agent.** SDK integration, SKAdNetwork schema and deep-link files are meant to be done by a coding agent in your repo, not by reading docs for a week.

## What it will do

| Area | Plan |
|---|---|
| Attribution | Apple Ads (AdServices), Google Ads, Meta on Android (install referrer), Unity Ads |
| iOS privacy frameworks | SKAdNetwork and AdAttributionKit postback collection and decoding |
| Revenue | Generic purchase events, RevenueCat webhooks, ad revenue |
| Spend | Cost connectors per network, return on ad spend by campaign |
| Links | Deep links and deferred deep links |
| Conversions out | Send events back to ad networks so campaigns can optimise |
| Access | Open schema, raw export, MCP server for questions in plain language |
| SDKs | Flutter first, then native iOS and Android, React Native, Unity |

## What it will not do

- Device fingerprinting. Apple prohibits it.
- Pretend every network is equal. Some networks share install-level data only with approved partners. Where that applies, openMMP reports the network's own totals alongside Apple's postbacks and says so.

## Roadmap

1. **Milestone 1: first production app.** Flutter SDK, attribution for Apple Ads, Google and Meta on Android, SKAdNetwork postbacks, RevenueCat revenue, running in a live subscription app.
2. **Milestone 2: public alpha.** One-command self-hosting, cost connectors, deep links, a migration path from AppsFlyer, documentation.
3. **Milestone 3: hosted cloud.** Accounts, billing, managed network connections.

Details live in the [issues](../../issues) and [milestones](../../milestones).

## Repository layout

```
site/    Landing page served at openmmp.io
```

More folders (server, SDKs, connectors) arrive with milestone 1.

## Contributing

The project is at the design stage, so the most useful contributions right now are:

- Telling us what you pay for attribution today and which features you actually use.
- Experience with ad-network attribution APIs, especially Google's App Conversion Tracking API and Meta's Conversions API for app events.

Open an [issue](../../issues) to start a conversation.

## Licence

Not chosen yet. The current proposal is AGPL-3.0 for the server and MIT for the SDKs; see the licence issue in the tracker. Until a licence file is added, all rights are reserved.

AppsFlyer is a trademark of its owner. openMMP is not affiliated with or endorsed by AppsFlyer.
