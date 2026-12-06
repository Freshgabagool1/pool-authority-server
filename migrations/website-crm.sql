-- Website/CRM integration v1. Additive, transactional, safe to re-run.
begin;
-- Pool Authority website lead inbox + follow-up workflow
-- Backward-compatible: the existing website-inquiries Edge Function can continue
-- inserting the original v2_leads columns while the CRM fills these nullable fields.

ALTER TABLE public.v2_leads
  ADD COLUMN IF NOT EXISTS lead_kind TEXT,
  ADD COLUMN IF NOT EXISTS last_contact_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS quote_id UUID REFERENCES public.quotes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS job_id UUID REFERENCES public.one_time_jobs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS original_message TEXT,
  ADD COLUMN IF NOT EXISTS internal_notes TEXT,
  ADD COLUMN IF NOT EXISTS originating_page TEXT,
  ADD COLUMN IF NOT EXISTS requested_service TEXT,
  ADD COLUMN IF NOT EXISTS preferred_service_date DATE,
  ADD COLUMN IF NOT EXISTS estimated_total NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS quote_details JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS utm_source TEXT,
  ADD COLUMN IF NOT EXISTS utm_medium TEXT,
  ADD COLUMN IF NOT EXISTS utm_campaign TEXT,
  ADD COLUMN IF NOT EXISTS utm_content TEXT,
  ADD COLUMN IF NOT EXISTS utm_term TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notification_status TEXT,
  ADD COLUMN IF NOT EXISTS notification_error TEXT;

CREATE INDEX IF NOT EXISTS idx_v2_leads_follow_up
  ON public.v2_leads(org_id, next_follow_up_at)
  WHERE status NOT IN ('won', 'lost');
CREATE INDEX IF NOT EXISTS idx_v2_leads_assigned
  ON public.v2_leads(org_id, assigned_to, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_leads_website_request
  ON public.v2_leads(org_id, ((metadata->>'request_id')))
  WHERE metadata->>'request_id' IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.v2_lead_activities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  lead_id UUID NOT NULL REFERENCES public.v2_leads(id) ON DELETE CASCADE,
  activity_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  channel TEXT,
  performed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_v2_lead_activities_lead
  ON public.v2_lead_activities(org_id, lead_id, occurred_at DESC);

ALTER TABLE public.v2_lead_activities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "v2_lead_activities_org_scoped" ON public.v2_lead_activities;
CREATE POLICY "v2_lead_activities_org_scoped"
  ON public.v2_lead_activities FOR ALL TO authenticated
  USING (org_id = (SELECT org_id FROM public.profiles WHERE id = auth.uid()))
  WITH CHECK (org_id = (SELECT org_id FROM public.profiles WHERE id = auth.uid()));

-- Preserve the exact payload already received and classify existing website rows.
UPDATE public.v2_leads
SET
  lead_kind = COALESCE(
    lead_kind,
    CASE WHEN notes ILIKE '%QUOTE REQUEST%PENDING MANUAL REVIEW%'
      THEN 'quote_calculator' ELSE 'general_contact' END
  ),
  original_message = COALESCE(original_message, notes),
  last_contact_at = COALESCE(last_contact_at, contacted_at)
WHERE metadata->>'origin' = 'website';

-- Extract only the stable Service line. The CRM also parses the legacy notes block
-- at render time, so no submitted text is destroyed or rewritten here.
UPDATE public.v2_leads
SET requested_service = COALESCE(
  requested_service,
  NULLIF(BTRIM((regexp_match(notes, '(?im)^Service:[[:space:]]*(.+)$'))[1]), '')
)
WHERE metadata->>'origin' = 'website'
  AND requested_service IS NULL;


-- Pool Authority unified communications timeline (Quo-ready)
-- Additive only: does not alter billing, invoices, customers, service history, or email delivery.

CREATE TABLE IF NOT EXISTS public.customer_communications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  lead_id UUID REFERENCES public.v2_leads(id) ON DELETE SET NULL,

  provider TEXT NOT NULL DEFAULT 'manual',
  external_event_id TEXT,
  external_activity_id TEXT,
  external_conversation_id TEXT,
  external_contact_id TEXT,

  channel TEXT NOT NULL CHECK (channel IN ('call', 'sms', 'voicemail', 'email', 'note')),
  direction TEXT NOT NULL DEFAULT 'internal' CHECK (direction IN ('inbound', 'outbound', 'internal')),
  status TEXT,
  from_address TEXT,
  to_address TEXT,
  phone_normalized TEXT,
  subject TEXT,
  body TEXT,
  summary TEXT,
  transcript TEXT,
  recording_url TEXT,
  duration_seconds INTEGER,

  requires_follow_up BOOLEAN NOT NULL DEFAULT FALSE,
  follow_up_due_at TIMESTAMPTZ,
  follow_up_status TEXT NOT NULL DEFAULT 'none'
    CHECK (follow_up_status IN ('none', 'open', 'done', 'dismissed')),
  follow_up_note TEXT,
  assigned_to UUID REFERENCES public.profiles(id) ON DELETE SET NULL,

  performed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT customer_communications_person_check
    CHECK (customer_id IS NOT NULL OR lead_id IS NOT NULL OR phone_normalized IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_communications_provider_event
  ON public.customer_communications(org_id, provider, external_event_id)
  WHERE external_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_communications_customer_time
  ON public.customer_communications(org_id, customer_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_communications_lead_time
  ON public.customer_communications(org_id, lead_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_communications_phone_time
  ON public.customer_communications(org_id, phone_normalized, occurred_at DESC)
  WHERE phone_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_communications_follow_up
  ON public.customer_communications(org_id, follow_up_due_at)
  WHERE requires_follow_up = TRUE AND follow_up_status = 'open';

ALTER TABLE public.customer_communications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "customer_communications_org_scoped" ON public.customer_communications;
CREATE POLICY "customer_communications_org_scoped"
  ON public.customer_communications FOR ALL TO authenticated
  USING (org_id = (SELECT org_id FROM public.profiles WHERE id = auth.uid()))
  WITH CHECK (org_id = (SELECT org_id FROM public.profiles WHERE id = auth.uid()));

-- Service-role webhook ingestion bypasses RLS. Browser users remain restricted to their org.
COMMENT ON TABLE public.customer_communications IS
  'Unified CRM communication history. Quo webhook events are idempotent by provider/external_event_id.';


-- Supabase-only functions, called by the authenticated website-inquiries Edge Function.
-- The website receives no database credential. Run in one transaction.

create schema if not exists website_intake;
revoke all on schema website_intake from public,anon,authenticated;
create table if not exists website_intake.receipts (
 request_id uuid primary key, payload_hash text not null,
 lead_id uuid not null, email_sent boolean not null default false,
 email_id text, created_at timestamptz not null default now()
);
alter table website_intake.receipts enable row level security;
revoke all on website_intake.receipts from public,anon,authenticated;
create or replace function public.website_submit_inquiry(p_request_id uuid,p_hash text,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r website_intake.receipts%rowtype; new_lead uuid; k text; v text;
begin
 if p_request_id is null or p_hash is null or p_hash !~ '^[a-f0-9]{64}$' or p_payload is null or jsonb_typeof(p_payload)<>'object' or octet_length(p_payload::text)>12000 then raise exception 'Invalid inquiry'; end if;
 foreach k in array array['name','email','town','address','service','poolType','message'] loop
  v:=p_payload->>k;
  if jsonb_typeof(p_payload->k) is distinct from 'string' or v is null or length(btrim(v))=0 then raise exception 'Invalid inquiry';end if;
 end loop;
 if length(p_payload->>'name')>100 or length(p_payload->>'email')>254 or length(p_payload->>'town')>100 or length(p_payload->>'address')>200 or length(p_payload->>'message')>3000 or length(coalesce(p_payload->>'phone',''))>30 then raise exception 'Invalid inquiry';end if;
 if p_payload->>'service' not in ('Weekly maintenance','Pool opening','Pool closing','Water testing / green pool cleanup','Equipment repair','Pool inspection','Leak detection','One-time cleaning','Pool liner replacement','Pool safety cover','First-time-owner consultation','Not sure yet') or p_payload->>'poolType' not in ('Not sure','Inground','Above-ground','Commercial') then raise exception 'Invalid inquiry'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 select * into r from website_intake.receipts where request_id=p_request_id;
 if found then
  if r.payload_hash<>p_hash then raise exception 'Request conflict';end if;
  return jsonb_build_object('email_sent',r.email_sent);
 end if;
 insert into public.v2_leads(org_id,source,address,city,state,owner_name,contact_phone,contact_email,score,status,notes,metadata,updated_at)
 values('2067852e-f0d9-40a8-9553-7043ed13999d'::uuid,'manual',p_payload->>'address',p_payload->>'town','NY',p_payload->>'name',nullif(p_payload->>'phone',''),p_payload->>'email',50,'new',
 'Website inquiry ['||p_request_id::text||']'||chr(10)||'Service: '||(p_payload->>'service')||chr(10)||'Pool: '||(p_payload->>'poolType')||chr(10)||(p_payload->>'message'),jsonb_build_object('origin','website','request_id',p_request_id),now()) returning id into new_lead;
 update public.v2_leads set
  lead_kind=case when p_payload->'intake'->>'kind'='quote_calculator' then 'quote_calculator' else 'general_contact' end,
  original_message=p_payload->>'message',requested_service=p_payload->>'service',
  preferred_service_date=nullif(p_payload->'intake'->>'preferredDate','')::date,
  estimated_total=nullif(p_payload->'intake'->>'estimatedTotal','')::numeric,
  quote_details=coalesce(p_payload->'intake'->'details','{}'::jsonb)||jsonb_build_object('pool',p_payload->>'poolType'),
  originating_page=left(p_payload->'attribution'->>'page',200),
  utm_source=left(p_payload->'attribution'->>'source',100),utm_medium=left(p_payload->'attribution'->>'medium',100),
  utm_campaign=left(p_payload->'attribution'->>'campaign',100),utm_content=left(p_payload->'attribution'->>'content',100),
  metadata=metadata||jsonb_build_object('intake_version',2,'attribution',coalesce(p_payload->'attribution','{}'::jsonb)),
  notification_status='pending',next_follow_up_at=now()+interval '1 day'
 where id=new_lead;
 insert into public.v2_lead_activities(org_id,lead_id,activity_type,summary,channel,metadata)
 values('2067852e-f0d9-40a8-9553-7043ed13999d',new_lead,'website_received','Website request received; staff review required.','website',jsonb_build_object('request_id',p_request_id));
 insert into public.customer_communications(org_id,lead_id,provider,external_event_id,channel,direction,status,from_address,subject,body,summary)
 values('2067852e-f0d9-40a8-9553-7043ed13999d',new_lead,'website',p_request_id::text,'email','inbound','received',p_payload->>'email','Website request: '||(p_payload->>'service'),p_payload->>'message','Website inquiry received');
 insert into website_intake.receipts(request_id,payload_hash,lead_id) values(p_request_id,p_hash,new_lead);
 return jsonb_build_object('email_sent',false);
end;$$;
create or replace function public.website_mark_email_sent(p_request_id uuid,p_hash text,p_email_id text)
returns void language plpgsql security definer set search_path='' as $$
begin
 if p_email_id is null or length(p_email_id) not between 1 and 200 then raise exception 'Invalid email receipt';end if;
 update website_intake.receipts set email_sent=true,email_id=p_email_id where request_id=p_request_id and payload_hash=p_hash;
 if not found then raise exception 'Unknown inquiry';end if;
 update public.v2_leads set notification_status='accepted',notification_error=null
 where id=(select lead_id from website_intake.receipts where request_id=p_request_id);
end;$$;
revoke all on function public.website_submit_inquiry(uuid,text,jsonb),public.website_mark_email_sent(uuid,text,text) from public,anon,authenticated;
grant execute on function public.website_submit_inquiry(uuid,text,jsonb),public.website_mark_email_sent(uuid,text,text) to service_role;


-- Recover fields from legacy text without overwriting staff edits or the original message.
update public.v2_leads l set
 requested_service=coalesce(nullif((regexp_match(l.notes,'(?m)^Requested service: ([^\r\n]+)'))[1],''),l.requested_service),
 notification_status=coalesce(l.notification_status,case when r.email_sent then 'accepted' else 'pending' end),
 preferred_service_date=coalesce(l.preferred_service_date,(regexp_match(l.notes,'Preferred date \(not reserved\): ([0-9]{4}-[0-9]{2}-[0-9]{2})'))[1]::date),
 estimated_total=coalesce(l.estimated_total,replace((regexp_match(l.notes,'Estimated total: \$([0-9,]+)'))[1],',','')::numeric)
from website_intake.receipts r where r.lead_id=l.id and l.metadata->>'origin'='website';
-- Included in supabase-website-crm-integration.sql. Every action is one DB transaction.
alter table public.v2_leads
 add column if not exists approved_price numeric(12,2),
 add column if not exists customer_approved_at timestamptz,
 add column if not exists approval_note text;

create or replace function public.crm_lead_action(p_lead_id uuid,p_action text,p_data jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare l public.v2_leads%rowtype; actor public.profiles%rowtype; c public.customers%rowtype;
 new_id uuid; summary text; channel text; t timestamptz; price numeric; job_day date; detail jsonb; job_tech uuid;
begin
 select * into actor from public.profiles where id=auth.uid();
 if actor.id is null or actor.org_id is null or actor.role not in ('admin','owner') or actor.is_active is false then raise exception 'Administrator access required'; end if;
 select * into l from public.v2_leads where id=p_lead_id and org_id=actor.org_id for update;
 if not found then raise exception 'Lead not found'; end if;
 if p_data is null or jsonb_typeof(p_data)<>'object' or octet_length(p_data::text)>20000 then raise exception 'Invalid action'; end if;
 if p_action='update' then
  if p_data ? 'status' and p_data->>'status' not in ('new','contacted','awaiting_response','quote_sent','won','lost','unreachable') then raise exception 'Invalid status'; end if;
  if nullif(p_data->>'assigned_to','') is not null and not exists(select 1 from public.profiles where id=(p_data->>'assigned_to')::uuid and org_id=actor.org_id and is_active is not false) then raise exception 'Invalid assignee'; end if;
  update public.v2_leads set
   status=coalesce(p_data->>'status',status),
   assigned_to=case when p_data ? 'assigned_to' then nullif(p_data->>'assigned_to','')::uuid else assigned_to end,
   next_follow_up_at=case when p_data ? 'next_follow_up_at' then nullif(p_data->>'next_follow_up_at','')::timestamptz else next_follow_up_at end,
   won_at=case when p_data->>'status'='won' then coalesce(won_at,now()) else won_at end,
   updated_at=now() where id=l.id;
  summary=left(coalesce(p_data->>'summary','Updated lead follow-up'),2000);
 elsif p_action='review' then
  update public.v2_leads set reviewed_at=now(),reviewed_by=actor.id,updated_at=now() where id=l.id;
  summary='Staff reviewed the inquiry; scheduling still requires customer approval';
 elsif p_action='activity' then
  channel=p_data->>'channel'; summary=btrim(p_data->>'summary');
  if channel not in ('call','text','email','note') or summary is null or length(summary) not between 1 and 5000 then raise exception 'Enter an activity note'; end if;
  if channel<>'note' then
   update public.v2_leads set last_contact_at=now(),contacted_at=coalesce(contacted_at,now()),status=case when status='new' then 'contacted' else status end,updated_at=now() where id=l.id;
  end if;
  insert into public.customer_communications(org_id,customer_id,lead_id,provider,channel,direction,status,summary,body,performed_by)
   values(actor.org_id,l.customer_id,l.id,'manual',case when channel='text' then 'sms' else channel end,
    case when channel='note' then 'internal' else 'outbound' end,'logged',summary,summary,actor.id);
 elsif p_action in ('link_customer','create_customer') then
  if l.customer_id is not null then return to_jsonb(l); end if;
  -- Serializes matching and creation within this organization, including concurrent leads.
  perform pg_advisory_xact_lock(hashtextextended(actor.org_id::text||':lead-customer',0));
  if p_action='link_customer' then
   select * into c from public.customers where id=(p_data->>'customer_id')::uuid and org_id=actor.org_id;
   if not found then raise exception 'Customer not found'; end if;
   new_id=c.id; summary='Linked existing customer';
  else
   if exists(select 1 from public.customers where org_id=actor.org_id and
    ((nullif(btrim(l.contact_email),'') is not null and lower(btrim(email))=lower(btrim(l.contact_email))) or
     (length(regexp_replace(coalesce(l.contact_phone,''),'\D','','g'))>=10 and right(regexp_replace(phone,'\D','','g'),10)=right(regexp_replace(l.contact_phone,'\D','','g'),10)))) then
     raise exception 'A matching customer exists. Review and link that customer first.';
   end if;
   insert into public.customers(org_id,name,address,city,state,zip,email,phone,pool_type,pool_gallons,status,notes,tags)
    values(actor.org_id,coalesce(nullif(l.owner_name,''),'Website lead'),l.address,l.city,l.state,l.zip,l.contact_email,l.contact_phone,
     case l.quote_details->>'pool' when 'Inground' then 'inground' when 'Above-ground' then 'above-ground' else null end,null,'active',
     'Created from lead '||l.id||'. Pool size and equipment require confirmation.',
     jsonb_build_object('needsPoolDetails',true,'acquisition',jsonb_build_object('source',case when l.metadata->>'origin'='website' then 'website' else l.source end,'campaignName',coalesce(l.utm_campaign,'')))) returning id into new_id;
   summary='Created customer from lead';
  end if;
  update public.v2_leads set customer_id=new_id,updated_at=now() where id=l.id;
  update public.customer_communications set customer_id=new_id where lead_id=l.id and org_id=actor.org_id and customer_id is null;
 elsif p_action='draft_quote' then
  if l.quote_id is not null then return to_jsonb(l); end if;
  select * into c from public.customers where id=l.customer_id and org_id=actor.org_id;
  if not found then raise exception 'Link the customer first'; end if;
  price=coalesce(l.approved_price,l.estimated_total,0);
  insert into public.quotes(org_id,customer_id,customer_name,customer_email,customer_phone,customer_address,quote_number,quote_date,valid_until,line_items,subtotal,tax_rate,tax_amount,total,status,notes)
   values(actor.org_id,c.id,c.name,c.email,c.phone,c.address,'WEB-'||upper(left(replace(l.id::text,'-',''),12)),
    (now() at time zone 'America/New_York')::date,(now() at time zone 'America/New_York')::date+30,
    jsonb_build_array(jsonb_build_object('type','service','description',coalesce(l.requested_service,'Requested pool service'),'quantity',1,'price',price)),price,0,0,price,'draft',
    'Staff must verify scope, price and tax treatment before sending. Website lead '||l.id||'. '||coalesce(l.original_message,l.notes,'')) returning id into new_id;
  update public.v2_leads set quote_id=new_id,updated_at=now() where id=l.id;
  summary='Prepared draft quote for staff review; no email sent';
 elsif p_action='approve' then
  if l.job_id is not null then raise exception 'A job is already linked. Edit the job to change booked work.'; end if;
  if coalesce(p_data->>'price','') !~ '^\d{1,6}(\.\d{1,2})?$' then raise exception 'Enter the final customer-approved total'; end if;
  price=(p_data->>'price')::numeric; summary=btrim(p_data->>'note');
  if summary is null or length(summary) not between 5 and 2000 then raise exception 'Record how and when the customer approved the work and price'; end if;
  update public.v2_leads set approved_price=price,customer_approved_at=now(),approval_note=summary,
   reviewed_at=now(),reviewed_by=actor.id,updated_at=now() where id=l.id;
  summary='Staff confirmed customer approval at $'||price||': '||summary;
 elsif p_action='schedule' then
  if l.job_id is not null then return to_jsonb(l); end if;
  if l.customer_approved_at is null or l.reviewed_at is null or l.approved_price is null then raise exception 'Record customer approval of the scope and price before scheduling'; end if;
  if not exists(select 1 from public.customers where id=l.customer_id and org_id=actor.org_id) then raise exception 'Link the customer first'; end if;
  if coalesce(p_data->>'date','') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'Choose a job date'; end if;
  job_day=(p_data->>'date')::date;
  if job_day < (now() at time zone 'America/New_York')::date then raise exception 'Choose today or a future job date'; end if;
  if coalesce(p_data->>'time','')<>'' and p_data->>'time' !~ '^([01]\d|2[0-3]):[0-5]\d$' then raise exception 'Invalid time'; end if;
  -- Older clients omit job_assigned_to and keep their original scheduling behavior.
  job_tech=case when p_data ? 'job_assigned_to' then nullif(p_data->>'job_assigned_to','')::uuid else l.assigned_to end;
  if job_tech is not null and not exists(select 1 from public.profiles where id=job_tech and org_id=actor.org_id and is_active is not false) then raise exception 'Choose an active team member'; end if;
  insert into public.one_time_jobs(org_id,customer_id,assigned_tech,job_type,date,scheduled_time,price,status,notes)
   values(actor.org_id,l.customer_id,job_tech,case l.requested_service when 'Pool opening' then 'opening' when 'Pool closing' then 'closing' else 'other' end,
    job_day,coalesce(p_data->>'time',''),l.approved_price,'scheduled',coalesce(l.requested_service,'Pool service')||' — website lead '||l.id||chr(10)||coalesce(l.original_message,l.notes,'')||chr(10)||'Customer approval: '||l.approval_note) returning id into new_id;
  update public.v2_leads set job_id=new_id,status='won',won_at=coalesce(won_at,now()),next_follow_up_at=null,updated_at=now() where id=l.id;
  summary='Scheduled approved work for '||job_day||' at $'||l.approved_price;
 else raise exception 'Unsupported lead action'; end if;
 insert into public.v2_lead_activities(org_id,lead_id,activity_type,summary,channel,performed_by,metadata)
  values(actor.org_id,l.id,p_action,summary,channel,actor.id,jsonb_build_object('linked_id',new_id));
 select * into l from public.v2_leads where id=l.id;
 return to_jsonb(l);
end;$$;
revoke all on function public.crm_lead_action(uuid,text,jsonb) from public,anon;
grant execute on function public.crm_lead_action(uuid,text,jsonb) to authenticated;

-- A durable outbox makes explicit staff email sends safe to retry.
create table if not exists public.lead_email_outbox (
 id uuid primary key,org_id uuid not null,lead_id uuid not null references public.v2_leads(id),
 performed_by uuid not null,to_address text not null,subject text not null,body text not null,
 payload_hash text not null,status text not null default 'pending',provider_id text,
 created_at timestamptz not null default now(),accepted_at timestamptz
);
alter table public.lead_email_outbox enable row level security;
revoke all on public.lead_email_outbox from anon,authenticated;
grant all on public.lead_email_outbox to service_role;

create or replace function public.crm_prepare_lead_email(p_id uuid,p_actor uuid,p_lead uuid,p_subject text,p_body text,p_hash text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor public.profiles%rowtype;l public.v2_leads%rowtype;r public.lead_email_outbox%rowtype;
begin
 select * into actor from public.profiles where id=p_actor;
 if actor.id is null or actor.role not in ('owner','admin') or actor.is_active is false then raise exception 'Administrator access required'; end if;
 select * into l from public.v2_leads where id=p_lead and org_id=actor.org_id;
 if not found or l.contact_email is null or l.contact_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Lead email unavailable'; end if;
 if p_id is null or p_hash !~ '^[a-f0-9]{64}$' or length(btrim(p_subject)) not between 1 and 200 or length(btrim(p_body)) not between 1 and 10000 then raise exception 'Invalid email'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
 select * into r from public.lead_email_outbox where id=p_id;
 if found then
  if r.org_id<>actor.org_id or r.lead_id<>l.id or r.payload_hash<>p_hash then raise exception 'Email request conflict'; end if;
  return to_jsonb(r);
 end if;
 insert into public.lead_email_outbox(id,org_id,lead_id,performed_by,to_address,subject,body,payload_hash)
  values(p_id,actor.org_id,l.id,actor.id,l.contact_email,p_subject,p_body,p_hash) returning * into r;
 return to_jsonb(r);
end;$$;

create or replace function public.crm_accept_lead_email(p_id uuid,p_provider_id text)
returns void language plpgsql security definer set search_path='' as $$
declare r public.lead_email_outbox%rowtype;c uuid;
begin
 if p_provider_id is null or length(p_provider_id) not between 1 and 200 then raise exception 'Missing provider receipt'; end if;
 select * into r from public.lead_email_outbox where id=p_id for update;
 if not found then raise exception 'Unknown email'; end if;
 if r.status='accepted' then return; end if;
 update public.lead_email_outbox set status='accepted',provider_id=p_provider_id,accepted_at=now() where id=p_id;
 update public.v2_leads set last_contact_at=now(),contacted_at=coalesce(contacted_at,now()),status=case when status='new' then 'contacted' else status end,updated_at=now() where id=r.lead_id returning customer_id into c;
 insert into public.v2_lead_activities(org_id,lead_id,activity_type,summary,channel,performed_by,metadata)
  values(r.org_id,r.lead_id,'email_accepted','Email accepted by delivery provider: '||r.subject,'email',r.performed_by,jsonb_build_object('outbox_id',r.id,'provider_id',p_provider_id));
 insert into public.customer_communications(org_id,customer_id,lead_id,provider,external_event_id,channel,direction,status,to_address,subject,body,summary,performed_by)
  values(r.org_id,c,r.lead_id,'resend','lead-email/'||r.id,'email','outbound','accepted',r.to_address,r.subject,r.body,r.subject,r.performed_by);
end;$$;
revoke all on function public.crm_prepare_lead_email(uuid,uuid,uuid,text,text,text), public.crm_accept_lead_email(uuid,text) from public,anon,authenticated;
grant execute on function public.crm_prepare_lead_email(uuid,uuid,uuid,text,text,text), public.crm_accept_lead_email(uuid,text) to service_role;

notify pgrst,'reload schema';
commit;
