# Passing on Apple's postbacks

Apple posts its [anonymous ad reports](../docs/postbacks.md) only to a bare domain such as `openmmp.io`, never to a subdomain. This Cloudflare Worker takes the two paths there and hands them to the openMMP server. The rest of the site is not touched. You need it if the domain is on Cloudflare and the server runs elsewhere.

It stores nothing, passes nothing on about the caller, and returns the server's status. Cloudflare's log of requests is off, because it would keep the addresses of the phones; only failures are logged. If the server is down, Apple gets a 500 and tries again, up to nine times over nine days.

## Deploy

1. In `wrangler.jsonc`, put your domain in both `routes` and the server's address in `SERVER`.
2. The bare domain needs a [proxied DNS record](https://developers.cloudflare.com/workers/configuration/routing/routes/) in Cloudflare. A site that already runs there has one. [Routes go before](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) a Worker that serves the whole domain.
3. `cd edge && npx wrangler deploy`
4. Send [Apple's example](../docs/postbacks.md#1-pass-on-two-paths). Do not continue before it says `"signature_valid":true`.

**Turn off Bot Fight Mode** for the domain. It [can challenge](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/) requests that do not come from a browser, and rules cannot make an exception. Check other rules that block or challenge, too.

**Is it working later?** `npx wrangler tail openmmp-postbacks` shows requests as they come, and [doctor](../docs/doctor.md) shows the latest postback of each app.
