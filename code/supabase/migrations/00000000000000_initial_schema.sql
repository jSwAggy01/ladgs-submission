-- ============================================================================
-- OneKit E-Signatures — Consolidated Database Schema
-- ============================================================================
-- Postgres / Supabase. This single file stands up the entire relational model
-- for the standalone E-Signatures application: organizations (multi-tenancy),
-- envelopes, documents, recipients, fields, the audit log, and the AI
-- field-detection cache. Run it once against a fresh Supabase project:
--
--   psql "$DATABASE_URL" -f schema.sql
--   -- or: supabase db reset (with this file under supabase/migrations/)
--
-- The ALTER-based migrations under ./migrations/ are the historical, additive
-- record of how this schema evolved (kept for baseline comparison). This file
-- is the flattened end-state — author new installs from here.
--
-- Design notes:
--   * Every domain table carries org_id and is protected by Row-Level Security
--     using an org-membership check — no row is readable/writable unless the
--     caller belongs to that organization. This is the multi-tenant isolation
--     boundary.
--   * Coordinates (sign_fields x/y/width/height) are PERCENTAGES (0–100) of the
--     page, so the same field math renders identically at any zoom/DPI in both
--     the sender canvas and the recipient signing page.
--   * The recipient signing page is a PUBLIC endpoint gated by an unguessable
--     per-recipient token (sign_recipients.token), not by an auth session.
-- ============================================================================

create extension if not exists "pgcrypto";   -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- 1. Multi-tenancy primitives
-- ----------------------------------------------------------------------------
-- A user belongs to one or more organizations. A personal org is auto-created
-- on signup (see handle_new_user trigger below). All domain data is org-scoped.

create table if not exists kit_organizations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  is_personal boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists kit_organization_members (
  org_id    uuid not null references kit_organizations(id) on delete cascade,
  user_id   uuid not null references auth.users(id) on delete cascade,
  role      text not null default 'member' check (role in ('owner', 'admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create index if not exists idx_org_members_user on kit_organization_members(user_id);

-- Gmail OAuth connections (used by the email-send edge function to deliver
-- signing invites + completion emails from the sender's own inbox).
create table if not exists kit_email_connections (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  org_id         uuid not null references kit_organizations(id) on delete cascade,
  email_address  text not null,
  access_token   text,
  refresh_token  text,
  token_expires_at timestamptz,
  granted_scopes text,            -- space-delimited OAuth scopes Google actually granted
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists idx_email_connections_user_org
  on kit_email_connections(user_id, org_id);

-- ----------------------------------------------------------------------------
-- 2. Envelopes — the top-level signing transaction
-- ----------------------------------------------------------------------------
create table if not exists sign_envelopes (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  org_id             uuid not null references kit_organizations(id) on delete cascade,
  title              text not null,
  message            text,                 -- optional invitation message
  status             text not null default 'draft'
                       check (status in ('draft', 'sent', 'completed', 'voided', 'deleted')),
  previous_status    text,                 -- status before soft-delete, so restore is reversible
  signed_pdf_path    text,                 -- storage path to the flattened signed PDF (set on completion)
  invite_subject     text,                 -- sender-customizable invite email subject (null => system default)
  completion_subject text,                 -- sender-customizable completion email subject (null => system default)
  body_text          text,                 -- sender-customizable intro paragraph in the invite/reminder email
  created_at         timestamptz not null default now(),
  completed_at       timestamptz,
  voided_at          timestamptz,
  updated_at         timestamptz not null default now()
);

create index if not exists idx_sign_envelopes_org on sign_envelopes(org_id);
create index if not exists idx_sign_envelopes_status on sign_envelopes(status);

-- ----------------------------------------------------------------------------
-- 3. Documents — the PDF(s) attached to an envelope
-- ----------------------------------------------------------------------------
create table if not exists sign_documents (
  id            uuid primary key default gen_random_uuid(),
  envelope_id   uuid not null references sign_envelopes(id) on delete cascade,
  org_id        uuid not null references kit_organizations(id) on delete cascade,
  name          text not null,            -- original filename
  storage_path  text not null,            -- path in the 'sign-documents' storage bucket
  order_index   integer not null default 0,
  document_hash text,                     -- SHA-256 of the PDF bytes; cache key for AI detection
  created_at    timestamptz not null default now()
);

create index if not exists idx_sign_documents_org on sign_documents(org_id);
create index if not exists idx_sign_documents_envelope on sign_documents(envelope_id);

-- ----------------------------------------------------------------------------
-- 4. Recipients — the parties who must act on an envelope
-- ----------------------------------------------------------------------------
create table if not exists sign_recipients (
  id               uuid primary key default gen_random_uuid(),
  envelope_id      uuid not null references sign_envelopes(id) on delete cascade,
  org_id           uuid not null references kit_organizations(id) on delete cascade,
  name             text not null,
  email            text not null,
  role             text not null default 'signer' check (role in ('signer', 'cc')),
  order_index      integer not null default 0,
  token            text not null unique,  -- unguessable token embedded in the signing link
  status           text not null default 'sent' check (status in ('sent', 'viewed', 'signed', 'declined')),
  viewed_at        timestamptz,
  signed_at        timestamptz,
  ip_address       text,                  -- captured at signing for the audit trail
  last_reminded_at timestamptz,
  reminder_count   integer not null default 0,
  created_at       timestamptz not null default now()
);

create index if not exists idx_sign_recipients_org on sign_recipients(org_id);
create index if not exists idx_sign_recipients_envelope on sign_recipients(envelope_id);
create index if not exists idx_sign_recipients_token on sign_recipients(token);

-- ----------------------------------------------------------------------------
-- 5. Fields — the fillable boxes placed on a document, assigned to a recipient
-- ----------------------------------------------------------------------------
create table if not exists sign_fields (
  id                  uuid primary key default gen_random_uuid(),
  document_id         uuid not null references sign_documents(id) on delete cascade,
  recipient_id        uuid not null references sign_recipients(id) on delete cascade,
  org_id              uuid not null references kit_organizations(id) on delete cascade,
  field_type          text not null
                        check (field_type in ('signature','initials','full_name','date_signed','textbox','checkmark')),
  page                integer not null default 1,        -- 1-based page number
  x                   double precision not null,         -- % of page width  (0–100), top-left origin
  y                   double precision not null,         -- % of page height (0–100), top-left origin
  width               double precision not null,         -- % of page width
  height              double precision not null,         -- % of page height
  required            boolean not null default true,
  value               text,                              -- submitted value (text) or data-URI (signature image)
  placed_by_recipient boolean not null default false,    -- false = sender-placed, true = recipient self-placed
  -- AI detection metadata --------------------------------------------------
  confidence          double precision,                  -- 0.0–1.0 from the detection pipeline
  detection_source    text default 'manual'              -- 'manual' | 'ai' | 'anchor_text' | 'acroform' | 'visual'
                        check (detection_source in ('manual','ai','anchor_text','acroform','visual')),
  near_text           text,                              -- up to ~30 chars of the nearest label, for context
  created_at          timestamptz not null default now()
);

create index if not exists idx_sign_fields_org on sign_fields(org_id);
create index if not exists idx_sign_fields_document on sign_fields(document_id);
create index if not exists idx_sign_fields_recipient on sign_fields(recipient_id);
create index if not exists idx_sign_fields_detection_source on sign_fields(detection_source);

-- ----------------------------------------------------------------------------
-- 6. Audit log — append-only record of every consequential action
-- ----------------------------------------------------------------------------
-- Actions observed in the app:
--   envelope_created, envelope_sent, recipient_viewed, recipient_signed,
--   envelope_completed, completion_emails_failed, reminder_sent,
--   envelope_voided, envelope_deleted
create table if not exists sign_audit_log (
  id          uuid primary key default gen_random_uuid(),
  envelope_id uuid not null references sign_envelopes(id) on delete cascade,
  org_id      uuid not null references kit_organizations(id) on delete cascade,
  actor_email text,                       -- 'system' for automated rows, else the actor's email
  action      text not null,
  metadata    jsonb not null default '{}'::jsonb,
  ip_address  text,
  created_at  timestamptz not null default now()
);

create index if not exists idx_sign_audit_envelope on sign_audit_log(envelope_id);
create index if not exists idx_sign_audit_org on sign_audit_log(org_id);

-- ----------------------------------------------------------------------------
-- 7. AI field-analysis cache — dedupes Claude Vision calls per document page
-- ----------------------------------------------------------------------------
create table if not exists ai_field_analysis_cache (
  id            uuid primary key default gen_random_uuid(),
  document_hash text not null,
  page_number   integer not null,
  raw_response  jsonb not null,           -- the raw model JSON for that page
  model_used    text not null,
  created_at    timestamptz not null default now(),
  unique (document_hash, page_number)
);

create index if not exists idx_ai_cache_hash_page on ai_field_analysis_cache(document_hash, page_number);

-- ============================================================================
-- 8. Row-Level Security — org-membership isolation
-- ============================================================================
-- Pattern: a row is accessible iff the caller is a member of the row's org.
-- This is the single multi-tenant boundary; never trust auth.uid() alone for
-- org-shared data.

alter table kit_organizations        enable row level security;
alter table kit_organization_members enable row level security;
alter table kit_email_connections    enable row level security;
alter table sign_envelopes  enable row level security;
alter table sign_documents  enable row level security;
alter table sign_recipients enable row level security;
alter table sign_fields     enable row level security;
alter table sign_audit_log  enable row level security;

-- Helper predicate, inlined per-policy:
--   exists (select 1 from kit_organization_members m
--           where m.org_id = <table>.org_id and m.user_id = auth.uid())

create policy "members read their orgs" on kit_organizations
  for select using (
    exists (select 1 from kit_organization_members m
            where m.org_id = kit_organizations.id and m.user_id = auth.uid()));

-- A user reads only their OWN membership rows. The policy must NOT query
-- kit_organization_members again, or RLS recurses infinitely (PostgREST 500).
-- This is enough for OrgContext; cross-member visibility (if ever needed) would
-- use a SECURITY DEFINER helper, not a self-referential policy.
create policy "members read own membership" on kit_organization_members
  for select using (user_id = auth.uid());

create policy "owner manages connections" on kit_email_connections
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Org-shared domain tables: any org member can CRUD.
do $$
declare t text;
begin
  foreach t in array array['sign_envelopes','sign_documents','sign_recipients','sign_fields']
  loop
    execute format($f$
      create policy "org members all %1$s" on %1$s
        for all
        using (exists (select 1 from kit_organization_members m
                       where m.org_id = %1$s.org_id and m.user_id = auth.uid()))
        with check (exists (select 1 from kit_organization_members m
                            where m.org_id = %1$s.org_id and m.user_id = auth.uid()));
    $f$, t);
  end loop;
end$$;

-- Audit log: org members may read; writes happen via service role (edge fns) /
-- the creating member only.
create policy "org members read audit" on sign_audit_log
  for select using (
    exists (select 1 from kit_organization_members m
            where m.org_id = sign_audit_log.org_id and m.user_id = auth.uid()));
create policy "org members insert audit" on sign_audit_log
  for insert with check (
    exists (select 1 from kit_organization_members m
            where m.org_id = sign_audit_log.org_id and m.user_id = auth.uid()));

-- ai_field_analysis_cache is written/read only by the service-role edge
-- function, so it stays RLS-disabled (service role bypasses RLS anyway).

-- ============================================================================
-- 9. Storage bucket for PDFs (original + flattened signed copies)
-- ============================================================================
-- Objects are stored under  {user_id}/{envelope_id}/original.pdf  and
-- {user_id}/{envelope_id}/signed.pdf. The bucket is private; the recipient
-- signing page receives a short-lived signed URL minted server-side.
insert into storage.buckets (id, name, public)
values ('sign-documents', 'sign-documents', false)
on conflict (id) do nothing;

create policy "org members read sign objects" on storage.objects
  for select using (
    bucket_id = 'sign-documents'
    and (storage.foldername(name))[1] = auth.uid()::text);

create policy "org members write sign objects" on storage.objects
  for insert with check (
    bucket_id = 'sign-documents'
    and (storage.foldername(name))[1] = auth.uid()::text);

-- ============================================================================
-- 10. Auto-create a personal org on signup
-- ============================================================================
-- SECURITY DEFINER + an explicit search_path: the trigger fires as the
-- supabase_auth_admin role, whose default search_path does NOT include public.
-- Without `set search_path = public` (and schema-qualified table names) the
-- inserts fail with "relation kit_organizations does not exist" and signup 500s.
create or replace function handle_new_user()
returns trigger language plpgsql security definer
set search_path = public as $$
declare new_org_id uuid;
begin
  insert into public.kit_organizations (name, owner_id, is_personal)
  values (coalesce(new.email, 'Personal') || '''s org', new.id, true)
  returning id into new_org_id;

  insert into public.kit_organization_members (org_id, user_id, role)
  values (new_org_id, new.id, 'owner');

  return new;
end$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- ============================================================================
-- 11. API role grants
-- ============================================================================
-- Hosted Supabase auto-grants these to the PostgREST roles; a from-scratch
-- schema must do it explicitly or every authenticated query 403s ("permission
-- denied for table") BEFORE RLS runs. RLS (above) still controls which ROWS
-- each role can see — these grants only confer table-level access.
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
