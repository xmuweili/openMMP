# Resources

Primary documentation for everything openMMP has to integrate with. Prefer these over vendor blog posts; platform rules change often, so check the page date before relying on a detail.

## Apple

| Topic | Link |
|---|---|
| AdServices attribution token (Apple Ads) | https://developer.apple.com/documentation/adservices |
| Apple Ads Attribution API overview | https://ads.apple.com/app-store/help/reporting/0028-apple-ads-attribution-api |
| Apple Ads and measurement providers | https://ads.apple.com/app-store/help/attribution/0027-mobile-measurement-providers |
| Apple Ads Platform API (campaigns and spend) | https://ads.apple.com/app-store/help/campaigns/0022-use-the-apple-ads-platform-api |
| SKAdNetwork | https://developer.apple.com/documentation/storekit/skadnetwork |
| AdAttributionKit | https://developer.apple.com/documentation/adattributionkit |
| AdAttributionKit and SKAdNetwork interoperability | https://developer.apple.com/documentation/adattributionkit/adattributionkit-skadnetwork-interoperability |
| Receiving SKAdNetwork postbacks (path, domain rule, retries) | https://developer.apple.com/documentation/storekit/receiving-ad-attributions-and-postbacks |
| Verifying a SKAdNetwork postback | https://developer.apple.com/documentation/storekit/verifying-an-install-validation-postback |
| AdAttributionKit: configuring an advertised app | https://developer.apple.com/documentation/adattributionkit/configuring-an-advertised-app |
| Verifying an AdAttributionKit postback | https://developer.apple.com/documentation/adattributionkit/verifying-a-postback |
| App Tracking Transparency | https://developer.apple.com/documentation/apptrackingtransparency |
| Universal links | https://developer.apple.com/documentation/xcode/supporting-universal-links-in-your-app |

## Google

| Topic | Link |
|---|---|
| App Conversion Tracking and Remarketing API | https://developers.google.com/app-conversion-tracking/api |
| Request and response specification | https://developers.google.com/app-conversion-tracking/api/request-response-specs |
| Linking a third-party provider (link ID, "Other provider") | https://support.google.com/google-ads/answer/7365001 |
| Developer token policy | https://developers.google.com/google-ads/api/docs/api-policy/developer-token |
| App Attribution Partners | https://support.google.com/google-ads/answer/12961402 |
| Play Install Referrer library | https://developer.android.com/google/play/installreferrer |
| Android App Links | https://developer.android.com/training/app-links |
| Google Ads API reporting (spend) | https://developers.google.com/google-ads/api/docs/reporting/overview |

## Meta

| Topic | Link |
|---|---|
| Meta install referrer (Android, encrypted campaign data) | https://developers.facebook.com/docs/app-ads/meta-install-referrer |
| Conversions API for app events | https://developers.facebook.com/docs/marketing-api/conversions-api/app-events |
| Conversions API as a platform | https://developers.facebook.com/documentation/ads-commerce/conversions-api/set-up-conversions-api-as-a-platform |
| Marketing API insights (spend) | https://developers.facebook.com/docs/marketing-api/insights |
| Becoming a Meta partner (login required) | https://www.facebook.com/business/marketing-partners/become-a-partner |

## TikTok

| Topic | Link |
|---|---|
| Measurement partner tracking | https://ads.tiktok.com/help/article/mobile-measurement-partner-mmp-tracking |
| Supported third-party measurement | https://ads.tiktok.com/help/article/tiktok-ads-manager-supported-3rd-party-measurement |
| Self-attributing integration for new apps | https://ads.tiktok.com/resources/help/article/integrate-to-san-for-new-apps |
| App Events SDK | https://ads.tiktok.com/help/article/how-to-integrate-tiktok-app-events-sdk |
| Marketing Partners program | https://ads.tiktok.com/business/en/marketing-partners |
| API for Business (reporting, events) | https://business-api.tiktok.com/portal/docs |

## Other networks

| Topic | Link |
|---|---|
| Snap unified attribution | https://businesshelp.snapchat.com/s/article/unified-attribution |
| Unity Ads custom attribution links | https://docs.unity.com/en-us/grow/acquire/partner-integration/custom/send-attribution-links |
| Unity Ads integration fundamentals | https://docs.unity.com/en-us/grow/acquire/partner-integration/integration-fundamentals |

## Revenue

| Topic | Link |
|---|---|
| RevenueCat webhooks | https://www.revenuecat.com/docs/integrations/webhooks |
| RevenueCat event types and fields | https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields |
| App Store Server Notifications | https://developer.apple.com/documentation/appstoreservernotifications |
| Google Play real-time developer notifications | https://developer.android.com/google/play/billing/getting-ready |

## Related open-source projects

| Project | What it is | Link |
|---|---|---|
| OpenAttribution | Open-source measurement platform, early stage | https://github.com/OpenAttribution/open-attribution |
| OpenPanel | Open-source product analytics | https://github.com/Openpanel-dev/openpanel |
| PostHog | Open-source product analytics suite | https://github.com/PostHog/posthog |
| Aptabase | Open-source app analytics | https://github.com/aptabase/aptabase |

## What each network gives a non-partner tool

| Network | Route | Data |
|---|---|---|
| Apple Ads | AdServices attribution API | Campaign and keyword per install |
| Google Ads | Own developer token and a link ID created with "Other provider" | Campaign, ad group, creative per install |
| Meta, Android | Install referrer decryption key | Campaign per install: same-session clicks from Google Play's referrer; views and later clicks from Meta's own |
| Meta, iOS | Apple postbacks | Aggregated |
| Unity Ads | Custom server-to-server links and postbacks | Per install; limited support from Unity |
| TikTok | TikTok's own SDK attributes for itself | Campaign totals and spend only |
| Snap | Conversions API | Optimisation and reporting inside Snap |

Still to confirm by testing: Google token approval for a new provider, whether Meta accepts install events from a non-partner integration, and TikTok's server-side app events access.
