-- Mailentwurf fuer das Outlook-Add-in: das Rechnungstool legt Empfaenger, Betreff
-- und Text ab, das Add-in im neuen Outlook-Mailfenster liest ihn mit derselben
-- Anmeldung und haengt das PDF aus rg_invoices an. Jeder sieht nur seine eigenen.

create table if not exists public.rg_mail_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  invoice_id uuid not null references public.rg_invoices(id) on delete cascade,
  to_addr text not null check (length(to_addr) between 3 and 1000),
  subject text not null check (length(subject) <= 500),
  html text not null check (length(html) <= 200000),
  file_name text not null check (file_name ~ '^[^/\\]{1,200}\.pdf$'),
  created_at timestamptz not null default now(),
  used_at timestamptz
);

create index if not exists rg_mail_drafts_user_idx on public.rg_mail_drafts (user_id, created_at desc);

alter table public.rg_mail_drafts enable row level security;

drop policy if exists rg_mail_drafts_own on public.rg_mail_drafts;
create policy rg_mail_drafts_own on public.rg_mail_drafts for all to authenticated
  using (user_id = auth.uid() and public.rg_is_member())
  with check (user_id = auth.uid() and public.rg_is_member());

revoke all on public.rg_mail_drafts from public, anon;
grant select, insert, update, delete on public.rg_mail_drafts to authenticated;

-- Alte Entwuerfe raeumen sich beim Anlegen eines neuen selbst weg (eigene, aelter als 3 Tage).
create or replace function public.rg_mail_drafts_cleanup() returns trigger
language plpgsql security invoker set search_path = public as $$
begin
  delete from public.rg_mail_drafts where user_id = new.user_id and created_at < now() - interval '3 days';
  return new;
end $$;

drop trigger if exists rg_mail_drafts_cleanup on public.rg_mail_drafts;
create trigger rg_mail_drafts_cleanup after insert on public.rg_mail_drafts
  for each row execute function public.rg_mail_drafts_cleanup();
