-- Apply to staging before deploying the issued-billing routes.
create table if not exists public.billing_operations (
  org_id uuid not null, operation_key text not null, kind text not null,
  state text not null, actor_id uuid not null, customer_id uuid not null,
  members jsonb not null, prior_links jsonb not null default '[]',
  result jsonb, created_at timestamptz not null default now(),
  primary key (org_id, operation_key)
);
alter table public.billing_operations enable row level security;
revoke all on public.billing_operations from public, anon, authenticated;
grant select, insert, update on public.billing_operations to service_role;

-- A customer lock serializes overlapping statement replacements and invoice credits.
-- Row equality catches changes to the amount, payments, dates, membership or lines,
-- even on older deployments where updated_at isn't maintained by a trigger.
create or replace function public.issued_billing_write(
  p_org uuid,p_actor uuid,p_customer uuid,p_key text,p_action text,p_rows jsonb,
  p_links jsonb,p_data jsonb
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  op billing_operations%rowtype; inv invoices%rowtype; expected jsonb;
  ids jsonb; allocations jsonb; ledger jsonb; snapshot jsonb; credit numeric;
  receipt_key text; statement jsonb; correction jsonb; original jsonb; new_id text;
begin
  if not exists(select 1 from profiles where id=p_actor and org_id=p_org and role in ('admin','owner') and is_active is not false) then
    raise exception 'Administrator access required';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_org::text || p_customer::text,0));
  select * into op from billing_operations where org_id=p_org and operation_key=p_key for update;
  if found and op.state='ready' then return op.result; end if;
  if jsonb_array_length(p_rows) not between 1 and 100 then raise exception 'Choose 1 to 100 invoices'; end if;
  select jsonb_agg(x->'id' order by x->>'id'),
         jsonb_object_agg(x->>'id',round((x->>'total')::numeric - coalesce((x#>>'{metadata,partialPayment,received}')::numeric,0),2))
    into ids,allocations from jsonb_array_elements(p_rows) x;
  if exists(select 1 from billing_operations other where other.org_id=p_org and other.customer_id=p_customer
      and other.state in ('pending','retiring') and other.operation_key<>p_key and other.members ?| array(select jsonb_array_elements_text(ids))) then
    raise exception 'Another replacement is in progress for these invoices';
  end if;
  select coalesce(paid_invoices,'{}') into strict ledger from organizations where id=p_org for share;
  for expected in select value from jsonb_array_elements(p_rows) order by value->>'id' loop
    select * into strict inv from invoices where org_id=p_org and customer_id=p_customer and id=(expected->>'id')::uuid for update;
    if to_jsonb(inv) <> expected or inv.status in ('paid','draft','void') or coalesce((inv.metadata->>'paymentReview') <> 'null',false)
      then raise exception 'Invoice changed or requires payment review. Reopen the preview.'; end if;
    for receipt_key in select unnest(array[inv.id::text, p_customer::text||'-'||(inv.metadata->>'billingMonth'),
            'quote-inv-'||(inv.metadata->>'quoteId'),'job-'||(inv.metadata->>'jobId')])
            union select 'job-'||value from jsonb_array_elements_text(coalesce(inv.metadata->'serviceIds','[]')) loop
      if receipt_key is not null and ledger->receipt_key->>'paid'='true' then raise exception 'A payment is already recorded. Review receipts.'; end if;
    end loop;
  end loop;
  perform set_config('pool_authority.billing_write','yes',true);
  if p_action='credit' then
    if jsonb_array_length(ids)<>1 or coalesce(inv.amount_paid,0)<>0 or coalesce(inv.metadata->'payments','{}')<>'{}' or coalesce(inv.stripe_payment_intent,'')<>'' then raise exception 'Review prior payments before crediting'; end if;
    credit=(p_data->>'creditCents')::integer/100.0;
    if credit<=0 or credit>=inv.total or coalesce(inv.tax_amount,0)<>0 or length(trim(p_data->>'reason'))<1 then raise exception 'Invalid credit or taxable invoice requires review'; end if;
    original=coalesce(inv.metadata#>'{billingCorrection,original}',jsonb_build_object('lineItems',inv.line_items,'total',inv.total,'subtotal',inv.subtotal,'invoiceDate',inv.invoice_date,'dueDate',inv.due_date,'invoiceNumber',inv.invoice_number));
    correction=jsonb_build_object('key',p_key,'reason',p_data->>'reason','credit',credit,'at',now(),'actor',p_actor,'original',original);
    insert into billing_operations values(p_org,p_key,'credit','ready',p_actor,p_customer,ids,p_links,
      jsonb_build_object('before',to_jsonb(inv),'afterTotal',inv.total-credit,'correction',correction),now());
    update invoices set total=total-credit,subtotal=subtotal-credit,
      line_items=coalesce(line_items,'[]')||jsonb_build_array(jsonb_build_object('id',p_key,'type','credit','quantity',1,'description',p_data->>'reason','price',-credit)),
      metadata=coalesce(metadata,'{}')||jsonb_build_object('billingCorrection',correction),updated_at=now() where id=inv.id;
    return jsonb_build_object('afterTotal',inv.total-credit);
  elsif p_action='reserve' then
    if op.operation_key is null then
      insert into billing_operations(org_id,operation_key,kind,state,actor_id,customer_id,members,prior_links,result)
        values(p_org,p_key,'statement','pending',p_actor,p_customer,ids,p_links,jsonb_build_object('allocations',allocations));
    elsif op.state<>'pending' or op.members<>ids or op.result->'allocations'<>allocations then raise exception 'Replacement changed. Review required.'; end if;
    return jsonb_build_object('state','pending');
  elsif p_action='publish' and op.state='pending' and op.members=ids and op.result->'allocations'=allocations then
    new_id=p_data->>'sessionId';
    statement=jsonb_build_object('number','STMT-'||left(p_key,12),'sessionId',new_id,'invoiceIds',ids,'amounts',allocations,
      'total',(select sum(value::numeric) from jsonb_each_text(allocations)),'at',now(),'operationKey',p_key);
    update invoices i set stripe_invoice_id=new_id,stripe_payment_link=p_data->>'paymentUrl',updated_at=now(),
      metadata=coalesce(i.metadata,'{}') || jsonb_build_object('statement',statement,'statementSessions',
        coalesce(i.metadata->'statementSessions','{}') || (case when i.stripe_invoice_id like 'plink_%' then jsonb_build_object(i.stripe_invoice_id,true) else '{}'::jsonb end) || (case when coalesce(i.metadata#>>'{statement,sessionId}','')<>'' then jsonb_build_object(i.metadata#>>'{statement,sessionId}',true) else '{}'::jsonb end) || jsonb_build_object(new_id,true))
      where i.org_id=p_org and i.customer_id=p_customer and ids ? i.id::text;
    update billing_operations set state='ready',result=p_data||jsonb_build_object('allocations',allocations) where org_id=p_org and operation_key=p_key;
    return p_data;
  end if;
  raise exception 'Invalid billing operation state';
end $$;
revoke all on function public.issued_billing_write(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.issued_billing_write(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb) to service_role;

-- Older devices can replay complete invoice rows from their offline queue.
-- Protect issued terms, correction history and the active statement assignment.
create or replace function public.protect_issued_snapshot() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  if coalesce(current_setting('pool_authority.billing_write',true),'')='yes' and (current_setting('role',true)='service_role' or (session_user='postgres' and current_setting('role',true)='none')) then return new; end if;
  if (old.stripe_invoice_id,old.stripe_payment_link) is distinct from (new.stripe_invoice_id,new.stripe_payment_link) then
    if not pg_try_advisory_xact_lock(hashtextextended(old.org_id::text || old.customer_id::text,0)) then raise exception 'Invoice checkout changed. Retry.'; end if;
    if exists(select 1 from public.billing_operations where org_id=old.org_id and customer_id=old.customer_id and state in ('pending','retiring') and members ? old.id::text) then
      raise exception 'A reviewed checkout replacement is underway';
    end if;
  end if;
  if old.status not in ('draft','void') and (old.metadata->>'type' in ('recurring','migrated-monthly','monthly','monthly-invoice','recurring-invoice') or old.metadata ? 'billingCorrection') and
     (new.total,new.subtotal,new.line_items,new.invoice_date,new.due_date,new.invoice_number,new.metadata->'billingCorrection',new.metadata->'serviceIds',new.metadata->'billingMonth',new.metadata->'paymentTerms')
       is distinct from
     (old.total,old.subtotal,old.line_items,old.invoice_date,old.due_date,old.invoice_number,old.metadata->'billingCorrection',old.metadata->'serviceIds',old.metadata->'billingMonth',old.metadata->'paymentTerms')
  then raise exception 'Issued invoice terms changed. Use the reviewed correction workflow.'; end if;
  if old.metadata#>>'{statement,operationKey}' is not null and
     (new.stripe_invoice_id,new.stripe_payment_link,new.metadata->'statement',new.metadata->'statementSessions') is distinct from
     (old.stripe_invoice_id,old.stripe_payment_link,old.metadata->'statement',old.metadata->'statementSessions')
  then raise exception 'Use the reviewed statement replacement workflow.'; end if;
  return new;
end $$;
create or replace trigger protect_issued_snapshot before update on public.invoices for each row execute function public.protect_issued_snapshot();
