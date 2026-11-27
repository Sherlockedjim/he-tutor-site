-- Rollback-only integration checks: no test reservation or HTTP request persists.
begin;
set local statement_timeout = '15s';
update private.booking_email_settings set enabled = false;
do $$
declare
  v_payload jsonb;
  v_result jsonb;
  v_claim jsonb;
  v_retry jsonb;
  v_job private.booking_email_notifications%rowtype;
  v_request_id uuid;
  v_count bigint;
  v_failed boolean := false;
begin
  assert not has_schema_privilege('anon', 'private', 'USAGE'), 'anon must not access notification storage';
  assert not has_function_privilege('anon', 'public.claim_booking_email(uuid,text,boolean)', 'EXECUTE'), 'anon must not claim jobs';
  assert not has_function_privilege('authenticated', 'public.finish_booking_email(uuid,uuid,text,text)', 'EXECUTE'), 'signed-in visitors must not finish jobs';
  assert has_function_privilege('service_role', 'public.claim_booking_email(uuid,text,boolean)', 'EXECUTE'), 'worker must be able to claim jobs';
  select count(*) into v_count from private.booking_email_notifications;
  insert into public.booking_slots(slot_date,slot_time,status) values ('2099-01-01','09:00','available'),('2099-01-01','10:00','available');
  v_payload := jsonb_build_object('student_name','邮件通知自动化测试','gender','男','grade','初二','subject','数学',
    'contact','test fixture','current_score','100','target_score','130','location_mode','online','expected_price','200',
    'notes','original note','selections',jsonb_build_array(jsonb_build_object('slot_date','2099-01-01','slot_times',jsonb_build_array('09:00','10:00'))));
  v_result := public.submit_booking_request(v_payload);
  v_request_id := (v_result->>'id')::uuid;
  select * into strict v_job from private.booking_email_notifications where request_id = v_request_id;
  assert v_job.status = 'pending' and v_job.attempts = 0, 'successful booking must queue exactly one notification';
  assert v_job.last_http_request_id is null, 'disabled delivery must not enqueue HTTP';
  assert v_job.booking_snapshot->>'lookup_code' = v_result->>'lookup_code', 'snapshot must match the booking';
  begin
    perform public.submit_booking_request(v_payload);
  exception when others then v_failed := true;
  end;
  assert v_failed, 'a reserved slot must reject the second booking';
  assert (select count(*) from private.booking_email_notifications) = v_count + 1, 'failed booking must not queue an email';
  assert public.claim_booking_email(v_job.id, repeat('0',64), true)->>'authorized' = 'false', 'invented delivery tokens must fail';
  v_claim := public.claim_booking_email(v_job.id, v_job.delivery_token, false);
  assert v_claim->>'configuration_required' = 'true', 'missing SMTP configuration must defer delivery';
  assert (select attempts from private.booking_email_notifications where id = v_job.id) = 0, 'configuration checks must not consume attempts';

  update private.booking_email_settings set enabled = true, recipient = 'owner@example.com', smtp_user = 'owner@example.com',
    admin_url = 'https://example.com/admin.html', function_url = 'https://example.com/booking-email';
  v_claim := public.claim_booking_email(v_job.id, v_job.delivery_token, true);
  assert v_claim->>'authorized' = 'true' and v_claim->>'lease_token' is not null, 'worker must acquire a lease';
  assert jsonb_array_length(v_claim->'payload'->'sessions') = 1, 'worker must see committed session links';
  assert (v_claim->'payload'->'sessions'->0->>'hours')::integer = 2, 'session must contain both hours';
  assert public.claim_booking_email(v_job.id, v_job.delivery_token, true)->>'skipped' = 'true', 'a second worker must not acquire the same job';
  assert not public.finish_booking_email(v_job.id,gen_random_uuid(),null,null), 'stale leases must not overwrite delivery';
  assert public.finish_booking_email(v_job.id,(v_claim->>'lease_token')::uuid,'smtp_connection_failed',null), 'SMTP failure must release the job for retry';
  assert (select status from public.booking_requests where id = v_request_id) = 'pending', 'SMTP failure must leave the booking successful';
  assert (select next_attempt_at > now() from private.booking_email_notifications where id = v_job.id), 'retry must apply backoff';
  assert public.claim_booking_email(v_job.id,v_job.delivery_token,true)->>'authorized' = 'false', 'old delivery tokens must be revoked';
  update public.booking_requests set notes = 'edited later' where id = v_request_id;
  select * into v_job from private.booking_email_notifications where id = v_job.id;
  v_retry := public.claim_booking_email(v_job.id,v_job.delivery_token,true);
  assert v_retry->'payload' = v_claim->'payload', 'retries must use the same frozen email payload';
  assert public.finish_booking_email(v_job.id,(v_retry->>'lease_token')::uuid,null,'test-message-id'), 'SMTP success must be recorded';
  select * into v_job from private.booking_email_notifications where id = v_job.id;
  assert v_job.status = 'sent' and v_job.sent_at is not null, 'successful notifications must stop retrying';
  assert public.claim_booking_email(v_job.id,v_job.delivery_token,true)->>'skipped' = 'true', 'sent emails must not be claimed again';

  update private.booking_email_notifications set status = 'pending', attempts = 4 where id = v_job.id;
  v_claim := public.claim_booking_email(v_job.id,v_job.delivery_token,true);
  assert public.finish_booking_email(v_job.id,(v_claim->>'lease_token')::uuid,'smtp_auth_failed',null);
  select * into v_job from private.booking_email_notifications where id = v_job.id;
  assert v_job.status = 'failed' and v_job.attempts = 5, 'retries must stop at the configured attempt limit';
end;
$$;
rollback;
