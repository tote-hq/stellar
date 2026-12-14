-- One timeline per order (#278): what the web did and what the sandbox job did.
-- Detail holds allowlisted keys only (apps/web/lib/obs/log.ts OBS_KEYS); never
-- an address, an email, a card, a code or free text.
-- A person applies this file with npm run db:migrate. The build does not.
--
-- RLS on and no policies, same as the other server-only tables: the server
-- uses service credentials. The anon key reads nothing.

create table order_event (
  id         bigserial primary key,
  order_id   text not null,
  source     text not null check (source in ('web', 'sandbox')),
  seq        integer,              -- sandbox job event seq; null for web events
  kind       text not null,
  at         timestamptz not null default now(),
  detail     jsonb not null default '{}'::jsonb,
  unique (order_id, source, seq)
);

create index order_event_order_at on order_event (order_id, at);

alter table order_event enable row level security;
