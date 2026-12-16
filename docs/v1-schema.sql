-- openMMP v1 schema draft (PostgreSQL 16+).
-- Rule: "facts" tables are append-only. "derived" tables can be dropped and
-- rebuilt from facts plus a rule set. That is what makes replay possible.

create schema if not exists mmp;
set search_path to mmp;

-- Configuration ------------------------------------------------------------

create table apps (
  app_id         uuid primary key,
  name           text not null,
  platform       text not null check (platform in ('ios','android')),
  store_id       text not null,             -- Apple numeric ID or Android package
  sdk_key_hash   text not null unique,      -- write-only key shipped in the app
  created_at     timestamptz not null default now(),
  unique (platform, store_id)
);

-- One row per published version of openmmp.yaml.
create table rule_sets (
  rule_set_id    bigint generated always as identity primary key,
  app_id         uuid not null references apps,
  version        int  not null,
  rules          jsonb not null,
  source_commit  text,
  created_at     timestamptz not null default now(),
  activated_at   timestamptz,
  unique (app_id, version),
  unique (app_id, rule_set_id)
);

-- Facts (append-only) ------------------------------------------------------

create table installs (
  install_id       uuid primary key,        -- created by the SDK
  app_id           uuid not null references apps,
  first_open_at    timestamptz not null,    -- device clock
  received_at      timestamptz not null default now(),
  is_reinstall     boolean,                 -- null when it cannot be known
  app_version      text,
  os_version       text,
  device_model     text,
  country          text,                    -- from IP; the IP is not stored
  tracking_status  text,                    -- authorized, denied, not_determined...
  environment      text not null default 'production'
                   check (environment in ('production','test')),
  unique (app_id, install_id)
);
create index on installs (app_id, first_open_at);

-- Advertising identifiers live apart so they can be deleted on their own.
create table install_identifiers (
  install_id  uuid not null references installs on delete cascade,
  kind        text not null check (kind in ('idfa','idfv','gaid','app_set_id')),
  value       text not null,
  seen_at     timestamptz not null default now(),
  primary key (install_id, kind, value)
);

create table install_users (
  app_id      uuid not null,
  install_id  uuid not null,
  user_id     text not null,                -- same ID used in RevenueCat
  linked_at   timestamptz not null,
  primary key (install_id, user_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);
create index on install_users (app_id, user_id);

create table events (
  app_id       uuid not null,
  event_id     uuid not null,               -- created by the SDK, used to dedupe
  install_id   uuid not null,
  name         text not null,
  occurred_at  timestamptz not null,
  received_at  timestamptz not null default now(),
  properties   jsonb not null default '{}',
  primary key (app_id, event_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);
create index on events (app_id, name, occurred_at);
create index on events (install_id, occurred_at);

-- Every piece of evidence about where an install came from, kept verbatim.
create table signals (
  signal_id    bigint generated always as identity primary key,
  app_id       uuid not null,
  install_id   uuid not null,
  source       text not null check (source in
                 ('apple_adservices','play_referrer','meta_referrer',
                  'google_ads_api','web_click')),
  method       text,                        -- for web_click: referrer, paste, account, link
  status       text not null check (status in ('match','no_match','error')),
  engagement   text check (engagement in ('click','view')),
  engaged_at   timestamptz,
  network      text,
  campaign_id  text,
  campaign     text,
  ad_group_id  text,
  ad_group     text,
  ad_id        text,
  keyword_id   text,
  raw          jsonb not null,              -- response as received, secrets removed
  received_at  timestamptz not null default now(),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);
create index on signals (install_id);

-- Web-to-app ---------------------------------------------------------------

create table web_page_views (
  app_id        uuid not null references apps,
  view_id       uuid not null,
  visitor_id    uuid,                       -- first-party, only with consent
  page          text not null,              -- path, without query string
  page_version  text,                       -- set by the site, e.g. "hero-b"
  source        text,                       -- search, ai_assistant, social, direct...
  referrer_host text,
  utm           jsonb not null default '{}',
  viewed_at     timestamptz not null,
  primary key (app_id, view_id)
);
create index on web_page_views (app_id, page, viewed_at);

create table web_clicks (
  app_id        uuid not null references apps,
  click_id      text not null,              -- random, carried to the store link
  view_id       uuid,
  page          text not null,
  page_version  text,
  source        text,
  cta           text,                       -- which button or link
  store         text not null check (store in ('app_store','play_store','web_app')),
  campaign_token text,                      -- the ct= value given to Apple
  clicked_at    timestamptz not null,
  primary key (app_id, click_id),
  foreign key (app_id, view_id) references web_page_views (app_id, view_id)
);
create index on web_clicks (app_id, campaign_token);

-- Apple postbacks are anonymous: there is deliberately no install_id here.
create table apple_postbacks (
  postback_id      text not null,           -- transaction-id or postback-identifier
  framework        text not null check (framework in ('skadnetwork','adattributionkit')),
  sequence_index   int  not null default 0,
  app_id           uuid references apps,    -- null when the store ID is unknown
  ad_network_id    text,
  source_id        text,
  did_win          boolean,
  fine_value       int,
  coarse_value     text,
  signature_valid  boolean not null,
  raw              jsonb not null,
  received_at      timestamptz not null default now(),
  primary key (framework, postback_id, sequence_index)
);

create table revenue_events (
  app_id         uuid not null references apps,
  source         text not null,             -- revenuecat, sdk
  source_id      text not null,             -- RevenueCat event id, used to dedupe
  user_id        text,
  install_id     uuid,                      -- set directly for SDK purchases
  kind           text not null,             -- trial, purchase, renewal, refund...
  product_id     text,
  amount_usd     numeric(14,4),             -- negative for refunds
  currency       text,
  amount_local   numeric(14,4),
  environment    text not null,
  occurred_at    timestamptz not null,
  raw            jsonb not null,
  received_at    timestamptz not null default now(),
  primary key (app_id, source, source_id)
);
create index on revenue_events (app_id, user_id);

-- Totals reported by others, for reconciliation. Never added to our own.
create table reported_totals (
  app_id       uuid not null references apps,
  reporter     text not null,               -- apple_ads, app_store_campaign, google_ads...
  day          date not null,
  campaign_id  text not null default '',
  metric       text not null check (metric in ('installs','spend','revenue')),
  value        numeric(16,4) not null,
  fetched_at   timestamptz not null default now(),
  primary key (app_id, reporter, day, campaign_id, metric, fetched_at)
);

-- Derived (rebuildable) ----------------------------------------------------

create table attributions (
  app_id             uuid not null,
  install_id         uuid not null,
  rule_set_id        bigint not null,
  outcome            text not null check (outcome in
                       ('attributed','organic','unknown')),
  winning_signal_id  bigint references signals on delete cascade,
  network            text,
  campaign_id        text,
  campaign           text,
  -- The receipt: every signal considered, accepted or rejected, and why.
  receipt            jsonb not null,
  decided_at         timestamptz not null default now(),
  primary key (install_id, rule_set_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade,
  foreign key (app_id, rule_set_id) references rule_sets (app_id, rule_set_id),
  check ((outcome = 'attributed') = (winning_signal_id is not null))
);
create index on attributions (app_id, rule_set_id, network, campaign_id);

-- Changes proposed by a person or an agent; applied only after approval.
create table proposals (
  proposal_id   uuid primary key,
  app_id        uuid not null references apps,
  kind          text not null,
  proposed_by   text not null,
  reason        text not null,
  change        jsonb not null,
  preview       jsonb not null,
  status        text not null default 'pending'
                check (status in ('pending','approved','rejected','applied')),
  decided_by    text,
  created_at    timestamptz not null default now(),
  decided_at    timestamptz
);
