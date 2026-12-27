set local search_path to mmp;

-- Apple's postbacks, checked against Apple's signature when they arrive.
-- * environment: test means that a developer made it. Apple signs those with
--   other keys, or gives 0 as the app that showed the ad.
-- * problem: why it cannot be trusted. Anyone can send one that claims to be
--   from Apple, so an untrusted one must not take the place of a real one with
--   the same ID.
alter table apple_postbacks
  add column conversion_type text not null check (conversion_type in ('download','redownload','re-engagement')),
  add column environment text not null check (environment in ('production','test')),
  add column problem text,
  add constraint apple_postbacks_problem_check check (signature_valid = (problem is null)),
  drop constraint apple_postbacks_pkey,
  add primary key (framework, signature_valid, postback_id, sequence_index);
create index on apple_postbacks (app_id, received_at);

-- One that names no app of ours is kept without an app, and only the owner of
-- the database can see it.
create policy no_app on apple_postbacks for insert to openmmp_server
  with check (app_id is null and (select mmp.current_app()) is null);

-- People's and assistants' own SQL sees only what Apple signed. Not raw: even
-- beside a valid signature it can hold text that anyone added on the way.
drop policy reader on apple_postbacks;
create policy reader on apple_postbacks for select to openmmp_reader
  using (signature_valid and app_id = (select mmp.reader_app()));
revoke select on apple_postbacks from openmmp_reader;
grant select (app_id, framework, postback_id, sequence_index, ad_network_id, source_id, did_win, conversion_type,
  fine_value, coarse_value, environment, received_at) on apple_postbacks to openmmp_reader;

create function app_for_apple_id(apple_id text) returns uuid
  language sql stable security definer set search_path = ''
  as $$ select app_id from mmp.apps where platform = 'ios' and store_id = apple_id $$;
revoke execute on function app_for_apple_id(text) from public;
grant execute on function app_for_apple_id(text) to openmmp_server;
