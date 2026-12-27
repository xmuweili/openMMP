set local search_path to mmp;

-- RevenueCat sends this in the Authorization header. Only the hash is kept.
alter table apps add column revenuecat_key_hash text;

-- Every ID RevenueCat knows the customer by. Someone who buys before signing in
-- has an anonymous one first.
alter table revenue_events add column user_ids text[] not null default '{}';
create index on revenue_events using gin (user_ids);
grant select (user_ids) on revenue_events to openmmp_reader;

-- Revenue with the install it belongs to. Worked out when read, because the
-- purchase can arrive before the app says who the user is.
-- * Revenue goes to the user's first install: a new phone or a reinstall did not
--   bring the customer.
-- * A purchase made under an anonymous ID is followed through any other event
--   that shares one of its IDs.
-- * A null install_id means the money is real but its source is not known.
create view revenue with (security_invoker) as
  select r.app_id, r.source, r.source_id, r.kind, r.product_id, r.amount_usd, r.currency, r.amount_local,
         r.environment, r.occurred_at, r.user_id, coalesce(r.install_id, first.install_id) as install_id
  from revenue_events r
  left join lateral (
    select i.install_id
    from install_users u join installs i using (app_id, install_id)
    where u.app_id = r.app_id and u.user_id in (
      select unnest(r.user_ids)
      union
      select unnest(o.user_ids) from revenue_events o where o.app_id = r.app_id and o.user_ids && r.user_ids)
    order by i.first_open_at, i.install_id limit 1
  ) first on true;
grant select on revenue to openmmp_server, openmmp_reader;
