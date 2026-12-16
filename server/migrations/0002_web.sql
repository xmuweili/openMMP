-- Website tracking: campaign tokens, and Apple's totals by campaign.
set local search_path to mmp;

-- Apple's pt= value. It names the developer account; without it Apple ignores ct=.
alter table apps add column apple_provider_token text;
grant select (apple_provider_token) on apps to openmmp_reader;

-- Which page and version a generated ct= token stands for. Apple allows 30
-- characters, too few to hold both.
create table web_campaigns (
  app_id         uuid not null references apps,
  token          text not null check (token = lower(token)),
  page           text not null,
  page_version   text,
  first_seen_at  timestamptz not null default now(),
  primary key (app_id, token)
);
alter table web_campaigns enable row level security;
create policy server on web_campaigns to openmmp_server
  using (app_id = (select mmp.current_app())) with check (app_id = (select mmp.current_app()));
create policy reader on web_campaigns for select to openmmp_reader
  using (app_id = (select mmp.reader_app()));
grant select, insert on web_campaigns to openmmp_server;
grant select on web_campaigns to openmmp_reader;

-- A visitor may accept analytics after the page view was sent. The ID can be
-- filled in then; nothing else about a view can change.
grant update (visitor_id) on web_page_views to openmmp_server;

-- Apple reports by day, week and month. The longer reports are not sums of the
-- daily ones: rows with fewer than 5 users are left out, so they hold more.
-- Apple also restates a date later. as_of is the report's own date, and the
-- newest one replaces everything said before about the same period.
alter table reported_totals
  add column period text not null default 'day' check (period in ('day','week','month')),
  add column as_of date not null default current_date,
  drop constraint reported_totals_pkey,
  add primary key (app_id, reporter, period, day, campaign_id, metric, as_of),
  drop constraint reported_totals_metric_check,
  add constraint reported_totals_metric_check
    check (metric in ('installs','redownloads','spend','revenue','proceeds','purchases'));
alter table reported_totals alter column as_of drop default;
comment on column reported_totals.day is 'First day of the period';

create view reported_totals_latest with (security_invoker) as
  select app_id, reporter, period, day, campaign_id, metric, value, as_of
  from (select *, max(as_of) over (partition by app_id, reporter, period, day, metric) as newest
        from reported_totals) t
  where as_of = newest;

-- Clicks beside Apple's totals for each page version. A null total means Apple
-- reported nothing for it, usually because fewer than 5 people were involved.
-- It does not mean zero. Totals here are never added to per-install results.
create view web_page_totals with (security_invoker) as
  with apple as (
    select app_id, period, day, lower(campaign_id) as token,
           sum(value) filter (where metric = 'installs')  as installs,
           sum(value) filter (where metric = 'purchases') as purchases,
           sum(value) filter (where metric = 'revenue')   as revenue_usd,
           sum(value) filter (where metric = 'proceeds')  as proceeds_usd
    from reported_totals_latest
    where reporter = 'app_store_campaign' and campaign_id <> ''
    group by 1, 2, 3, 4
  ), clicks as (
    select app_id, period, date_trunc(period, clicked_at at time zone 'UTC')::date as day,
           lower(campaign_token) as token, count(*) as clicks
    from web_clicks cross join unnest(array['day','week','month']) as period
    where campaign_token is not null
    group by 1, 2, 3, 4
  )
  select app_id, period, day, token as campaign_token, c.page, c.page_version,
         coalesce(clicks, 0) as clicks, installs, purchases, revenue_usd, proceeds_usd
  from apple full join clicks using (app_id, period, day, token)
  left join web_campaigns c using (app_id, token);

grant select on reported_totals_latest, web_page_totals to openmmp_server, openmmp_reader;
