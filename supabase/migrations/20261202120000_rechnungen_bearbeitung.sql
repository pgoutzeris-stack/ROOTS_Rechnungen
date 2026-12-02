-- Wer bearbeitet gerade welchen Entwurf? Das Rechnungstool meldet alle 30 s,
-- solange ein Entwurf offen ist. Ein Eintrag gilt 90 s. Andere sehen den
-- Bearbeiter und muessen das Oeffnen ausdruecklich bestaetigen.

create table if not exists public.rg_editing (
  invoice_id uuid primary key references public.rg_invoices(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  since timestamptz not null default now(),
  at timestamptz not null default now()
);

alter table public.rg_editing enable row level security;

drop policy if exists rg_editing_read on public.rg_editing;
create policy rg_editing_read on public.rg_editing for select to authenticated
  using (public.rg_is_member());

revoke all on public.rg_editing from public, anon;
grant select on public.rg_editing to authenticated;

-- Melden: haelt ein anderer den Entwurf (juenger als 90 s) und p_take ist false,
-- bleibt alles wie es ist und die Funktion nennt ihn. Sonst gehoert der Eintrag dem Aufrufer.
create or replace function public.rg_edit_touch(p_invoice uuid, p_take boolean default false)
returns table (email text, is_me boolean, since timestamptz, at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  cur public.rg_editing;
  me_mail text;
begin
  if not public.rg_is_member() then raise exception 'Kein Zugriff auf Rechnungen'; end if;
  select * into cur from public.rg_editing e where e.invoice_id = p_invoice for update;
  if found and cur.user_id <> auth.uid() and cur.at > now() - interval '90 seconds' and not p_take then
    return query select cur.email, false, cur.since, cur.at;
    return;
  end if;
  if not exists (select 1 from public.rg_invoices i where i.id = p_invoice and i.status = 'draft') then
    return;
  end if;
  me_mail := (select u.email from auth.users u where u.id = auth.uid());
  insert into public.rg_editing as e (invoice_id, user_id, email, since, at)
    values (p_invoice, auth.uid(), coalesce(me_mail, ''), now(), now())
  on conflict (invoice_id) do update
    set user_id = excluded.user_id, email = excluded.email, at = now(),
        since = case when e.user_id = excluded.user_id then e.since else now() end;
  return query select coalesce(me_mail, ''), true, (select e.since from public.rg_editing e where e.invoice_id = p_invoice), now();
end $$;

create or replace function public.rg_edit_release(p_invoice uuid)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.rg_is_member() then raise exception 'Kein Zugriff auf Rechnungen'; end if;
  delete from public.rg_editing e where e.invoice_id = p_invoice and e.user_id = auth.uid();
  -- alte Eintraege nebenbei aufraeumen
  delete from public.rg_editing e where e.at < now() - interval '1 day';
end $$;

revoke all on function public.rg_edit_touch(uuid, boolean) from public, anon;
revoke all on function public.rg_edit_release(uuid) from public, anon;
grant execute on function public.rg_edit_touch(uuid, boolean) to authenticated;
grant execute on function public.rg_edit_release(uuid) to authenticated;
