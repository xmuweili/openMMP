# Purchases from RevenueCat

RevenueCat tells openMMP about every trial, purchase, renewal and refund, and openMMP links them to the install, and so to the ad or page, that brought the customer. Webhooks need RevenueCat's Pro plan.

## Set up

1. Make a key for the app. It is shown once; running this again replaces it.

   ```bash
   docker compose exec -T server npm run set-secret -w @openmmp/server -- --app <app id> --name revenuecat
   ```

2. In RevenueCat, open Integrations, Webhooks, and add one:
   - **URL:** `https://YOUR-SERVER/v1/webhooks/revenuecat/<app id>`
   - **Authorization header:** the key from step 1
   - **Events:** all, for production and sandbox. If your iOS and Android apps share a RevenueCat project, add one webhook for each openMMP app. Purchases from the other platform's store are skipped, but web purchases would be counted in both, so limit those to one webhook.
3. Send a test event. RevenueCat should show status 200.
4. In the app, use **the same user ID** in both places, as soon as you know it:

   ```dart
   await Purchases.logIn(userId);
   await OpenMMP.setUserId(userId);
   ```

If your app has no sign-in, pass RevenueCat's own ID instead: `OpenMMP.setUserId(await Purchases.appUserID)`.

Then run [doctor](doctor.md): `revenuecat` should say that a purchase is linked. A sandbox purchase in a debug build is enough.

## Read it

The view `mmp.revenue` has one row per event:

```sql
select s.kind, s.network, s.campaign_id, sum(r.amount_usd) as usd
from mmp.revenue r left join mmp.install_sources s using (app_id, install_id)
where r.environment = 'production'
group by 1, 2, 3 order by usd desc nulls last;
```

Join `mmp.install_sources`, not `mmp.attributions`: after you change the rules an install has a decision for each version of them, and its money would count twice. [The report](report.md) does all of this for you.

| `kind` | `amount_usd` |
|---|---|
| `trial` | 0 |
| `purchase`, `trial_conversion`, `renewal`, `one_time_purchase` | What the customer paid, before the store's cut and with tax |
| `refund` | Negative |
| `refund_reversed` | Positive again |
| `cancellation`, `uncancellation`, `expiration`, `billing_issue`, `product_change`, `grant` | Empty: no money moved |

- **An empty amount on a purchase** means RevenueCat did not know the price. It is not zero.
- **An empty `install_id`** means the money is real but nothing links it to an install. Usually `setUserId` was not called, got a different ID, or the customer came before the SDK.
- **A user with several installs** counts for the first one. A new phone did not bring the customer. Real purchases go to a real install before a test one.
- **Sandbox purchases** have `environment` `test`.
- **History is not imported.** RevenueCat only sends what happens after the webhook exists.

Names, email addresses and other subscriber attributes are dropped on arrival. Deleting an install keeps its purchases without the link.
