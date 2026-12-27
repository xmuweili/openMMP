set local search_path to mmp;

-- A body given as text is read again on every call, and a session's temporary
-- types are found first. This form is read once, now.
create or replace function reader_app() returns uuid language sql stable
  return substring(current_user::text from '^openmmp_reader_([0-9a-f]{32})$')::uuid;

-- One row per production install, with the decision in force. Reports and
-- people's own SQL both start here.
-- * kind: existing_user had the app before it contained the SDK. The line is
--   our own clock: a phone, or anyone with the public key, can claim any
--   first_open_at. The hour is for the first customers of a new app, who
--   download it moments before the first message can arrive.
-- * outcome: pending has no decision yet, which is not the same as unknown.
-- * Several rule sets can have decided an install. The one activated last counts.
create view install_sources with (security_invoker) as
  with began as (
    select app_id, min(received_at) as at from installs where environment = 'production' group by app_id
  ), decided as (
    select distinct on (a.app_id, a.install_id)
           a.app_id, a.install_id, a.outcome, a.network, a.campaign_id, a.campaign, a.winning_signal_id, r.version
    from attributions a join rule_sets r using (app_id, rule_set_id)
    where r.activated_at <= now()
    order by a.app_id, a.install_id, r.activated_at desc, r.version desc
  )
  select i.app_id, i.install_id, i.first_open_at, i.country, i.app_version,
         case when i.installed_at < b.at - interval '1 hour' then 'existing_user'
              when i.is_reinstall then 'reinstall'
              else 'new' end as kind,
         coalesce(d.outcome, 'pending') as outcome,
         d.network, d.campaign_id, d.campaign, s.ad_group_id, s.ad_group, s.ad_id, s.keyword_id,
         s.source as evidence, s.engagement,
         -- Only web clicks have these.
         s.raw->>'page' as page, s.raw->>'page_version' as page_version, s.raw->>'source' as page_source,
         d.version as rules_version
  from installs i
  join began b using (app_id)
  left join decided d on d.app_id = i.app_id and d.install_id = i.install_id
  left join signals s on s.app_id = d.app_id and s.install_id = d.install_id and s.signal_id = d.winning_signal_id
  where i.environment = 'production';
grant select on install_sources to openmmp_server, openmmp_reader;

-- Same columns and rules as in 0005, with two changes.
-- * Works out each customer once and joins on equal values, instead of comparing
--   every purchase with every other: row-level security keeps the array index
--   from being used.
-- * Real money goes to a real install first, if the user has one. Someone who
--   tried a test build and bought later would otherwise drop out of reports.
create or replace view revenue with (security_invoker) as
  with customers as (
    select distinct app_id, environment, user_ids from revenue_events
  ), ids as (
    select app_id, environment, user_ids, unnest(user_ids) as id from customers
  ), aliases as ( -- IDs that appear together in some event
    select distinct app_id, id, unnest(user_ids) as other from ids
  ), owners as ( -- the first install, of each environment, of whoever an ID belongs to
    select distinct on (a.app_id, a.id, i.environment) a.app_id, a.id, i.environment, i.first_open_at, i.install_id
    from aliases a
    join install_users u on u.app_id = a.app_id and u.user_id = a.other
    join installs i on i.app_id = u.app_id and i.install_id = u.install_id
    order by a.app_id, a.id, i.environment, i.first_open_at, i.install_id
  ), linked as materialized ( -- without this Postgres may work it out again for every purchase
    select distinct on (d.app_id, d.environment, d.user_ids) d.app_id, d.environment, d.user_ids, o.install_id
    from ids d join owners o on o.app_id = d.app_id and o.id = d.id
    order by d.app_id, d.environment, d.user_ids, (o.environment = d.environment) desc, o.first_open_at, o.install_id
  )
  select r.app_id, r.source, r.source_id, r.kind, r.product_id, r.amount_usd, r.currency, r.amount_local,
         r.environment, r.occurred_at, r.user_id, coalesce(r.install_id, l.install_id) as install_id
  from revenue_events r left join linked l using (app_id, environment, user_ids);
drop index revenue_events_user_ids_idx;

-- Reversed refunds were dated at the original purchase.
update revenue_events set occurred_at = to_timestamp((raw->>'event_timestamp_ms')::numeric / 1000)
where kind = 'refund_reversed' and source = 'revenuecat';
