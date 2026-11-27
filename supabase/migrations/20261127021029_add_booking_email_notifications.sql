-- Existing booking tables are installed by supabase-schema.sql.
-- New installations: run that schema first, then this additive migration.
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.booking_email_settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  recipient text,
  smtp_user text,
  admin_url text,
  function_url text,
  check (not enabled or (recipient is not null and smtp_user is not null and admin_url is not null and function_url is not null
    and admin_url like 'https://%' and function_url like 'https://%'))
);
insert into private.booking_email_settings(singleton) values (true);

create table private.booking_email_notifications (
  id uuid primary key default gen_random_uuid(),
  request_id uuid unique references public.booking_requests(id) on delete cascade,
  kind text not null default 'booking' check (kind in ('booking','test')),
  booking_snapshot jsonb not null,
  payload jsonb,
  delivery_token text not null default encode(extensions.gen_random_bytes(32), 'hex'),
  status text not null default 'pending' check (status in ('pending','processing','sent','failed')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  last_http_request_id bigint,
  last_error text,
  message_id text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'booking' and request_id is not null) or (kind = 'test' and request_id is null))
);
create index booking_email_due_idx on private.booking_email_notifications(next_attempt_at)
where status in ('pending','processing');
alter table private.booking_email_settings enable row level security;
alter table private.booking_email_notifications enable row level security;
revoke all on private.booking_email_settings, private.booking_email_notifications from public, anon, authenticated;

create function private.dispatch_booking_emails(p_limit integer default 10)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_settings private.booking_email_settings%rowtype;
  v_job private.booking_email_notifications%rowtype;
  v_token text;
  v_http_id bigint;
  v_count integer := 0;
begin
  select * into v_settings from private.booking_email_settings where singleton;
  if not coalesce(v_settings.enabled, false) then return 0; end if;
  update private.booking_email_notifications
  set status = 'failed', last_error = 'worker_timeout', lease_token = null, lease_expires_at = null, updated_at = now()
  where status = 'processing' and lease_expires_at < now() and attempts >= 5;
  for v_job in
    select * from private.booking_email_notifications
    where attempts < 5 and next_attempt_at <= now()
      and (status = 'pending' or (status = 'processing' and lease_expires_at < now()))
    order by next_attempt_at, created_at
    limit greatest(1, least(coalesce(p_limit, 10), 20)) for update skip locked
  loop
    begin
      v_token := encode(extensions.gen_random_bytes(32), 'hex');
      select net.http_post(
        url := v_settings.function_url,
        headers := '{"Content-Type":"application/json"}'::jsonb,
        body := jsonb_build_object('notification_id', v_job.id, 'delivery_token', v_token),
        timeout_milliseconds := 60000
      ) into v_http_id;
      update private.booking_email_notifications
      set delivery_token = v_token, last_http_request_id = v_http_id,
          next_attempt_at = now() + interval '2 minutes', updated_at = now()
      where id = v_job.id;
      v_count := v_count + 1;
    exception when others then
      update private.booking_email_notifications
      set last_error = 'dispatch_failed', next_attempt_at = now() + interval '2 minutes', updated_at = now()
      where id = v_job.id;
    end;
  end loop;
  return v_count;
end;
$$;

create function private.enqueue_booking_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.booking_email_notifications(request_id, booking_snapshot)
  values (new.id, to_jsonb(new)) on conflict (request_id) do nothing;
  -- pg_net sends after COMMIT, after the parent RPC has inserted every hour.
  -- HTTP/SMTP errors do not roll back a successful booking.
  begin perform private.dispatch_booking_emails(1);
  exception when others then null; end;
  return new;
end;
$$;
create trigger booking_email_after_insert after insert on public.booking_requests
for each row execute function private.enqueue_booking_email();

create function public.claim_booking_email(p_notification_id uuid, p_delivery_token text, p_ready boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.booking_email_notifications%rowtype;
  v_settings private.booking_email_settings%rowtype;
  v_sessions jsonb;
  v_payload jsonb;
  v_lease uuid;
begin
  if not exists (select 1 from private.booking_email_notifications where id = p_notification_id and delivery_token = p_delivery_token) then
    return jsonb_build_object('authorized', false);
  end if;
  if not coalesce(p_ready, false) then return jsonb_build_object('authorized', true, 'configuration_required', true); end if;
  select * into v_settings from private.booking_email_settings where singleton;
  if not coalesce(v_settings.enabled, false) then return jsonb_build_object('authorized', true, 'skipped', true); end if;
  select * into v_job from private.booking_email_notifications
  where id = p_notification_id and delivery_token = p_delivery_token and attempts < 5
    and (status = 'pending' or (status = 'processing' and lease_expires_at < now()))
  for update skip locked;
  if not found then return jsonb_build_object('authorized', true, 'skipped', true); end if;
  if v_job.payload is null then
    if v_job.kind = 'test' then v_sessions := v_job.booking_snapshot->'sessions';
    else
      select coalesce(jsonb_agg(jsonb_build_object('slot_date', s.slot_date,
        'start_time', to_char(s.start_time, 'HH24:MI'), 'end_time', to_char(s.end_time, 'HH24:MI'), 'hours', s.hours)
        order by s.slot_date), '[]'::jsonb) into v_sessions
      from (select slot_date, min(slot_time) as start_time, max(slot_time) + interval '1 hour' as end_time, count(*)::integer as hours
        from public.booking_request_slots where request_id = v_job.request_id group by slot_date) s;
    end if;
    v_payload := v_job.booking_snapshot || jsonb_build_object('sessions', v_sessions, 'recipient', v_settings.recipient,
      'smtp_user', v_settings.smtp_user, 'admin_url', v_settings.admin_url, 'is_test', v_job.kind = 'test');
  else v_payload := v_job.payload; end if;
  v_lease := gen_random_uuid();
  update private.booking_email_notifications
  set status = 'processing', payload = v_payload, attempts = attempts + 1, lease_token = v_lease,
      lease_expires_at = now() + interval '90 seconds', updated_at = now()
  where id = v_job.id;
  return jsonb_build_object('authorized', true, 'notification_id', v_job.id, 'lease_token', v_lease, 'payload', v_payload);
end;
$$;

create function public.finish_booking_email(p_notification_id uuid, p_lease_token uuid, p_error_code text default null, p_message_id text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_error_code is not null and p_error_code not in ('smtp_auth_failed','smtp_connection_failed','smtp_send_failed','booking_payload_invalid') then
    raise exception 'invalid_error_code';
  end if;
  update private.booking_email_notifications
  set status = case when p_error_code is null then 'sent' when attempts >= 5 or p_error_code = 'booking_payload_invalid' then 'failed' else 'pending' end,
      last_error = p_error_code, message_id = case when p_error_code is null then left(p_message_id, 250) end,
      sent_at = case when p_error_code is null then now() end,
      next_attempt_at = now() + (power(2, greatest(attempts - 1, 0)) * interval '1 minute'),
      lease_token = null, lease_expires_at = null,
      delivery_token = encode(extensions.gen_random_bytes(32), 'hex'), updated_at = now()
  where id = p_notification_id and status = 'processing' and lease_token = p_lease_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- Supabase gives functions PUBLIC/anon execution by default. Revoke explicitly.
revoke all on function private.dispatch_booking_emails(integer) from public, anon, authenticated, service_role;
revoke all on function private.enqueue_booking_email() from public, anon, authenticated, service_role;
revoke all on function public.claim_booking_email(uuid,text,boolean) from public, anon, authenticated;
revoke all on function public.finish_booking_email(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.claim_booking_email(uuid,text,boolean) to service_role;
grant execute on function public.finish_booking_email(uuid,uuid,text,text) to service_role;

select cron.schedule('he-tutor-booking-email-retry', '* * * * *', 'select private.dispatch_booking_emails(10)');
