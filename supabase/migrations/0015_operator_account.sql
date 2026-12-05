-- One row per store login the operator worker can use.
-- The login itself stays in the worker environment (R10).
-- A person applies this file with npm run db:migrate. The build does not.
--
-- RLS on and no policies, same as admin_user: the server uses service
-- credentials. The anon key reads nothing.

create table operator_account (
  id text primary key,
  chain text not null check (chain in ('dia', 'coto')),
  status text not null check (status in ('free', 'busy', 'paused', 'off')),
  current_order text null,
  paused_reason text null,
  locked_at timestamptz null,
  spent_on date null,
  spent_centavos bigint not null default 0,
  updated_at timestamptz not null default now()
);

create index operator_account_chain_status on operator_account (chain, status);

alter table operator_account enable row level security;
