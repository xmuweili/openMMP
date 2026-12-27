# Running and changing the server

You need Node 24 or newer. Tests download a throwaway Postgres 17 through npm, so there is nothing else to install.

```bash
npm ci
npm run check   # type check, then all tests
```

To run the server you need a Postgres 16 or newer and a login that may create roles.

```bash
export DATABASE_URL=postgres://...
npm run create-app -w @openmmp/server -- --name "My app" --platform ios --store-id 123456789
npm start -w @openmmp/server
```

`create-app` prints the SDK key once. Rules come from [openmmp.example.yaml](../openmmp.example.yaml) unless you pass `--rules`. To change them later, see [rules.md](rules.md).

## Settings

| Setting | Meaning |
|---|---|
| `DATABASE_URL` | Required |
| `PORT` | Default 8080 |
| `CLIENT_IP_HEADER` | Header holding the caller's address, for rate limits. Set it when behind a proxy, otherwise every caller shares one limit. Only name a header your proxy always overwrites |
| `COUNTRY_HEADER` | Header holding a two-letter country, such as Cloudflare's `cf-ipcountry`. Without it, country is empty |
| `APPLE_KEY_ID`, `APPLE_ISSUER_ID` | App Store Connect API key, to import [Apple's campaign numbers](web.md#4-import-apples-numbers) |
| `APPLE_KEY` or `APPLE_KEY_FILE` | The key's `.p8` contents, or the path to that file |

## Sending data

`POST /v1/batch` with `Authorization: Bearer <SDK key>`, up to 100 items and 1 MB:

```json
{
  "sent_at": "2026-12-15T12:00:05Z",
  "items": [
    { "type": "install", "install_id": "<uuid>", "first_open_at": "2026-12-15T12:00:00Z" },
    { "type": "user", "install_id": "<uuid>", "user_id": "u_1", "linked_at": "2026-12-15T12:00:01Z" },
    { "type": "event", "event_id": "<uuid>", "install_id": "<uuid>", "name": "design_created", "occurred_at": "2026-12-15T12:00:02Z" }
  ]
}
```

Each item gets its own answer: `stored`, `duplicate` or `rejected`. Sending a batch again is always safe. Retry on 429, any 5xx or no answer. Do not retry a rejected item. An install has to arrive before, or earlier in the same batch than, its events.

An install may also carry `installed_at`, `is_reinstall`, `app_version`, `os_version`, `device_model`, `tracking_status` and `environment` (`production` or `test`).

For Apple Ads, an iOS install can be followed by `{ "type": "apple_ads", "install_id": "<uuid>", "token": "<AdServices token>" }`. The server asks Apple which ad it was, and again for up to a day if Apple isn't ready. The receipt can change when the answer arrives. Tokens are not kept.

An Android install can be followed by what the phone knows about its source:

```json
{ "type": "play_referrer", "install_id": "<uuid>", "referrer": "utm_source=...", "clicked_at": "2026-12-15T11:58:00Z" }
{ "type": "meta_referrer", "install_id": "<uuid>", "referrer": "{...}", "is_click": true, "engaged_at": "2026-12-15T11:58:00Z" }
```

An iOS install can be followed by the click in a link the visitor pasted: `{ "type": "paste", "install_id": "<uuid>", "click_id": "<uuid>" }`. On iOS a `user` item is matched by itself to that user's last tap on an App Store link of [your website](web.md#5-recognise-single-visitors-on-iphone).

A `meta_referrer` with a null `referrer` means Meta's apps were asked and know of no ad.

`sent_at` is the phone's clock at the moment of sending. If it differs from the server's by more than a minute, times are corrected and the correction is stored.

`GET /v1/installs/{id}/attribution` returns the receipt, or 202 while it is being decided. It leaves out matches by user ID, because anyone with the public key can claim one; the [report](report.md) has them. `DELETE /v1/installs/{id}` removes the install and everything linked to it. Revenue records stay, without the link.

Tracking a website is covered in [web.md](web.md), purchases in [revenue.md](revenue.md), Apple's anonymous ad reports in [postbacks.md](postbacks.md).

## Not there yet

On iOS, Apple Ads and website visitors who paste a link or sign in can be recognised so far. Google Ads campaigns follow with step 18 of the [plan](v1-plan.md#8-build-order). Advertising identifiers are not accepted, and v1 won't collect them.
