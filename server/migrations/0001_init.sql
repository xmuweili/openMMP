-- openMMP v1 schema (PostgreSQL 16+). Applied by server/src/migrate.ts.
-- Rule: "facts" tables are append-only. "derived" tables can be dropped and
-- rebuilt from facts plus a rule set. That is what makes replay possible.

create schema mmp;
set local search_path to mmp;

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
  app_id           uuid not null references apps,
  install_id       uuid not null,           -- created by the SDK
  first_open_at    timestamptz not null,    -- corrected by clock_offset_ms
  clock_offset_ms  bigint not null default 0, -- added to the device clock; subtract to undo
  received_at      timestamptz not null default now(),
  is_reinstall     boolean,                 -- null when it cannot be known
  app_version      text,
  os_version       text,
  device_model     text,
  country          text,                    -- from IP; the IP is not stored
  tracking_status  text,                    -- authorized, denied, not_determined...
  environment      text not null default 'production'
                   check (environment in ('production','test')),
  primary key (app_id, install_id)          -- per app: keys are public, IDs are claims
);
create index on installs (app_id, first_open_at);

-- Advertising identifiers live apart so they can be deleted on their own.
create table install_identifiers (
  app_id      uuid not null,
  install_id  uuid not null,
  kind        text not null check (kind in ('idfa','idfv','gaid','app_set_id')),
  value       text not null,
  seen_at     timestamptz not null default now(),
  primary key (app_id, install_id, kind, value),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);

create table install_users (
  app_id      uuid not null,
  install_id  uuid not null,
  user_id     text not null,                -- same ID used in RevenueCat
  linked_at   timestamptz not null,
  primary key (app_id, install_id, user_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);
create index on install_users (app_id, user_id);

create table events (
  app_id       uuid not null,
  event_id     uuid not null,               -- created by the SDK, used to dedupe
  install_id   uuid not null,
  name         text not null,
  occurred_at  timestamptz not null,        -- corrected by clock_offset_ms
  clock_offset_ms bigint not null default 0,
  received_at  timestamptz not null default now(),
  properties   jsonb not null default '{}',
  primary key (app_id, event_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);
create index on events (app_id, name, occurred_at);
create index on events (app_id, install_id, occurred_at);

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
  unique (app_id, install_id, signal_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade
);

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
  winning_signal_id  bigint,
  network            text,
  campaign_id        text,
  campaign           text,
  -- The receipt: every signal considered, accepted or rejected, and why.
  receipt            jsonb not null,
  decided_at         timestamptz not null default now(),
  primary key (app_id, install_id, rule_set_id),
  foreign key (app_id, install_id) references installs (app_id, install_id) on delete cascade,
  foreign key (app_id, install_id, winning_signal_id)
    references signals (app_id, install_id, signal_id) on delete cascade,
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

-- Job queue ----------------------------------------------------------------

create table jobs (
  job_id        bigint generated always as identity primary key,
  app_id        uuid not null references apps,
  kind          text not null,
  payload       jsonb not null default '{}',
  status        text not null default 'queued' check (status in ('queued','failed')),
  run_at        timestamptz not null default now(), -- pushed forward while a worker holds it
  attempts      int not null default 0,
  max_attempts  int not null default 10,
  last_error    text,
  created_at    timestamptz not null default now()
);
create index on jobs (run_at) where status = 'queued';

-- Roles and isolation ------------------------------------------------------
-- openmmp_server: the API and workers. Sees one app at a time, named by the
--   mmp.app_id setting. Trusted code sets it; callers never send SQL as this role.
-- openmmp_reader: parent of one login per app, for SQL written by a person or
--   an agent. A setting would be no protection there, because SQL can change
--   settings, so the app comes from the login's own name.

do $$ begin
  if not exists (select from pg_roles where rolname = 'openmmp_server') then
    create role openmmp_server nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'openmmp_reader') then
    create role openmmp_reader nologin;
  end if;
  if not exists (select from pg_auth_members where roleid = 'openmmp_server'::regrole
                 and member = current_user::regrole and set_option) then
    execute format('grant openmmp_server to %I with set true', current_user);
  end if;
end $$;

create function current_app() returns uuid language sql stable
  as $$ select nullif(current_setting('mmp.app_id', true), '')::uuid $$;

create function reader_app() returns uuid language sql stable
  as $$ select substring(current_user::text from '^openmmp_reader_([0-9a-f]{32})$')::uuid $$;

-- Finding the app behind a key has to happen before an app is selected.
create function app_for_sdk_key(key_hash text) returns uuid
  language sql stable security definer set search_path = ''
  as $$ select app_id from mmp.apps where sdk_key_hash = key_hash $$;
revoke execute on function app_for_sdk_key(text) from public;
grant execute on function app_for_sdk_key(text) to openmmp_server;

do $$ declare t text; begin
  for t in select c.relname from pg_class c
           where c.relnamespace = 'mmp'::regnamespace and c.relkind = 'r'
  loop
    execute format('alter table %I enable row level security', t);
    if t <> 'jobs' then
      execute format('create policy server on %I to openmmp_server
                      using (app_id = (select mmp.current_app()))
                      with check (app_id = (select mmp.current_app()))', t);
      execute format('create policy reader on %I for select to openmmp_reader
                      using (app_id = (select mmp.reader_app()))', t);
    end if;
  end loop;
end $$;

-- One worker serves every app.
create policy server on jobs to openmmp_server using (true) with check (true);

grant usage on schema mmp to openmmp_server, openmmp_reader;

-- Facts are append-only, so the server cannot change them. Deleting an install
-- on request is the one exception and cascades to everything about it.
grant select, insert on all tables in schema mmp to openmmp_server;
revoke insert on apps, rule_sets from openmmp_server;
grant delete on installs to openmmp_server;
grant update (install_id) on revenue_events to openmmp_server;
grant update, delete on attributions, jobs to openmmp_server;
grant update on proposals to openmmp_server;

-- Readers get no advertising identifiers, key hashes or raw billing payloads.
grant select on rule_sets, installs, install_users, events, signals, web_page_views,
  web_clicks, apple_postbacks, reported_totals, attributions, proposals to openmmp_reader;
grant select (app_id, name, platform, store_id, created_at) on apps to openmmp_reader;
grant select (app_id, source, source_id, user_id, install_id, kind, product_id, amount_usd,
  currency, amount_local, environment, occurred_at, received_at) on revenue_events to openmmp_reader;
