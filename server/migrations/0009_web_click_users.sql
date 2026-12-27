set local search_path to mmp;

-- Who was signed in on the website when they tapped an App Store link, if the
-- site says so. When the same user ID arrives from the app, the click is matched to
-- the install. Apart from the click, so that a person can be forgotten without
-- changing it. Readers get no access: these can be people who never installed
-- the app.
create table web_click_users (
  app_id     uuid not null,
  click_id   text not null,
  user_id    text not null,                 -- same ID the app passes to setUserId
  stored_at  timestamptz not null default now(),
  primary key (app_id, click_id),
  foreign key (app_id, click_id) references web_clicks (app_id, click_id) on delete cascade
);
create index on web_click_users (app_id, user_id);
create index on web_click_users (app_id, stored_at);
alter table web_click_users enable row level security;
create policy server on web_click_users to openmmp_server
  using (app_id = (select mmp.current_app())) with check (app_id = (select mmp.current_app()));
grant select, insert, delete on web_click_users to openmmp_server;
