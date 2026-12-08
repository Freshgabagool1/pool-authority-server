-- Server-only delivery ingestion. Keep recordings and transcripts restricted
-- to active office administrators in the organization that owns the line.
alter table public.customer_communications drop constraint customer_communications_person_check;
alter table public.customer_communications add constraint customer_communications_person_check
  check (customer_id is not null or lead_id is not null or phone_normalized is not null
         or (provider='quo' and external_activity_id is not null));
create unique index customer_communications_quo_activity
  on public.customer_communications(org_id,channel,external_activity_id) where provider='quo';

create policy quo_office_access on public.customer_communications as restrictive to authenticated
  using (provider <> 'quo' or exists (select 1 from public.profiles p where p.id=(select auth.uid())
    and p.org_id=customer_communications.org_id and p.role in ('admin','owner') and p.is_active is not false))
  with check (provider <> 'quo' or exists (select 1 from public.profiles p where p.id=(select auth.uid())
    and p.org_id=customer_communications.org_id and p.role in ('admin','owner') and p.is_active is not false));
create policy quo_server_insert on public.customer_communications as restrictive for insert to authenticated
  with check (provider <> 'quo');

create function public.quo_phone(v text) returns text language sql immutable strict set search_path='' as $$
  select case when v ~ '^[+0-9 ().-]+$' then
    case when (v not like '+%' and digits ~ '^1?[0-9]{10}$') or (v like '+1%' and digits ~ '^1[0-9]{10}$') then right(digits,10)
         when v like '+%' and digits ~ '^[1-9][0-9]{6,14}$' then '+'||digits end end
  from (select regexp_replace(v,'[^0-9]','','g') digits) n
$$;

create function public.record_quo_activity(p_org uuid,p_event jsonb) returns void
language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  r customer_communications%rowtype; target_phone text:=quo_phone(p_event->>'phone');
  kind text:=p_event->>'type'; slot text:=case when p_event->>'channel'='sms' then 'message' else kind end;
  at_time timestamptz:=(p_event->>'at')::timestamptz; stamp jsonb; matches uuid[]; lead_matches uuid[];
begin
  perform pg_advisory_xact_lock(hashtextextended(p_org::text||':'||(p_event->>'channel')||':'||(p_event->>'activity'),0));
  select * into r from customer_communications where org_id=p_org and provider='quo' and channel=p_event->>'channel'
    and external_activity_id=p_event->>'activity' for update;
  stamp=r.metadata#>array['quoVersions',slot];
  if stamp->>'id'=p_event->>'event' or ((stamp->>'at')::timestamptz,stamp->>'id') >= (at_time,p_event->>'event') then return; end if;
  if target_phone is not null and r.customer_id is null and r.lead_id is null then
    select array_agg(c.id) into matches from customers c where c.org_id=p_org and target_phone in (quo_phone(c.phone),quo_phone(c.alt_phone));
    select array_agg(l.id) into lead_matches from v2_leads l where l.org_id=p_org and quo_phone(l.contact_phone)=target_phone
      and l.status not in ('won','lost','unreachable');
    if cardinality(matches)=1 then r.customer_id=matches[1]; end if;
    if cardinality(lead_matches)=1 and coalesce(cardinality(matches),0)<=1 and
       (r.customer_id is null or exists(select 1 from v2_leads where id=lead_matches[1] and customer_id=r.customer_id))
       then r.lead_id=lead_matches[1]; end if;
  end if;
  r.metadata=coalesce(r.metadata,'{}') || jsonb_strip_nulls(jsonb_build_object(
    'quoVersions',coalesce(r.metadata->'quoVersions','{}')||jsonb_build_object(slot,jsonb_build_object('id',p_event->>'event','at',at_time)),
    'quoUrl',p_event->>'quoUrl','phoneNumberId',p_event->>'phoneNumberId','recordings',p_event->'recordings',
    'nextSteps',p_event->'nextSteps','voicemail',p_event->>'voicemail','voicemailUrl',p_event->>'voicemailUrl'));
  if r.follow_up_status is null then r.follow_up_status='none'; end if;
  if p_event->>'followUp' is not null and r.follow_up_status in ('none','open') then
    r.follow_up_status='open'; r.follow_up_note=coalesce(r.metadata->'nextSteps'->>0,p_event->>'followUp');
    r.follow_up_due_at=coalesce(r.follow_up_due_at,at_time);
  end if;
  if r.id is null then
    insert into customer_communications(org_id,provider,channel,external_activity_id,external_event_id,phone_normalized,
      occurred_at,metadata,direction) values(p_org,'quo',p_event->>'channel',p_event->>'activity',p_event->>'event',
      target_phone,coalesce((p_event->>'occurred')::timestamptz,at_time),'{}','internal') returning id into r.id;
  end if;
  update customer_communications set customer_id=r.customer_id,lead_id=r.lead_id,metadata=r.metadata,
    phone_normalized=coalesce(target_phone,phone_normalized), external_contact_id=coalesce(p_event->>'contact',external_contact_id),
    external_conversation_id=coalesce(p_event->>'conversation',external_conversation_id),
    direction=coalesce(p_event->>'direction',direction), from_address=coalesce(p_event->>'from',from_address),
    to_address=coalesce(p_event->>'to',to_address),subject=coalesce(p_event->>'subject',subject),
    status=coalesce(p_event->>'status',status),body=coalesce(p_event->>'body',body),
    summary=coalesce(p_event->>'summary',summary),transcript=coalesce(p_event->>'transcript',transcript),
    recording_url=coalesce(p_event->'recordings'->>0,recording_url),duration_seconds=coalesce((p_event->>'duration')::int,duration_seconds),
    occurred_at=least(occurred_at,coalesce((p_event->>'occurred')::timestamptz,at_time)),
    requires_follow_up=(r.follow_up_status<>'none'),follow_up_status=r.follow_up_status,
    follow_up_note=r.follow_up_note,follow_up_due_at=r.follow_up_due_at,updated_at=now()
    where id=r.id;
end $$;
revoke all on function public.record_quo_activity(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.record_quo_activity(uuid,jsonb) to service_role;

-- Office staff decide whether an unknown caller is a prospect. Repeated clicks
-- and concurrent conversions of separate calls from the same number converge.
create function public.quo_create_phone_lead(p_communication uuid) returns uuid
language plpgsql security invoker set search_path=public,pg_temp as $$
declare r customer_communications%rowtype; chosen uuid; ids uuid[];
begin
  select * into strict r from customer_communications where id=p_communication and provider='quo';
  if not exists(select 1 from profiles where id=(select auth.uid()) and org_id=r.org_id and role in ('admin','owner') and is_active is not false)
    then raise exception 'Administrator access required'; end if;
  if r.direction<>'inbound' or r.phone_normalized is null then raise exception 'An incoming phone number is required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(r.org_id::text||':'||r.phone_normalized,0));
  select * into strict r from customer_communications where id=p_communication for update;
  if r.lead_id is not null then return r.lead_id; end if;
  if r.customer_id is not null or exists(select 1 from customers c where c.org_id=r.org_id and r.phone_normalized in (quo_phone(c.phone),quo_phone(c.alt_phone)))
    then raise exception 'Review the matching customer before creating a lead'; end if;
  select array_agg(id) into ids from v2_leads where org_id=r.org_id and quo_phone(contact_phone)=r.phone_normalized and status not in ('won','lost','unreachable');
  if cardinality(ids)>1 then raise exception 'Multiple open leads match this number. Review them in Leads.'; end if;
  chosen=ids[1];
  if chosen is null then
    insert into v2_leads(org_id,source,address,owner_name,contact_phone,status,lead_kind,original_message,next_follow_up_at,metadata)
      values(r.org_id,'phone','','Phone inquiry · '||r.phone_normalized,coalesce(r.from_address,r.phone_normalized),'new','phone_inquiry',
        coalesce(r.body,r.metadata->>'voicemail'),now(),jsonb_build_object('origin','quo','communicationId',r.id)) returning id into chosen;
  end if;
  update customer_communications set lead_id=chosen,updated_at=now() where id=r.id;
  return chosen;
end $$;
revoke all on function public.quo_create_phone_lead(uuid) from public,anon;
grant execute on function public.quo_create_phone_lead(uuid) to authenticated;

-- Only the receiver can access this single named Vault item. The Quo API key
-- used for enrollment is never persisted. Store the signing secret before
-- enabling deliveries so a failed activation can be resumed.
create function public.quo_office_connection() returns jsonb
language sql security definer set search_path='' as $$
  select decrypted_secret::jsonb from vault.decrypted_secrets where name='pool_authority_quo_primary'
$$;
create function public.quo_save_office_connection(p_config jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare existing uuid; previous jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('pool_authority_quo_primary',0));
  select id,decrypted_secret::jsonb into existing,previous from vault.decrypted_secrets where name='pool_authority_quo_primary';
  if existing is null then
    perform vault.create_secret(p_config::text,'pool_authority_quo_primary');
  elsif previous->>'hookId'=p_config->>'hookId' and previous->>'orgId'=p_config->>'orgId' then
    perform vault.update_secret(existing,p_config::text);
  else
    raise exception 'A different office line is already enrolled';
  end if;
end $$;
revoke all on function public.quo_office_connection(),public.quo_save_office_connection(jsonb) from public,anon,authenticated;
grant execute on function public.quo_office_connection(),public.quo_save_office_connection(jsonb) to service_role;
