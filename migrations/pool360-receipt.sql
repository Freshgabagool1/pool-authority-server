-- Install after the existing inventory classification migration.
-- One transaction covers the quantities and the receipt used by retries.
create or replace function public.apply_pool360_receipt(p_org uuid, p_hash text, p_lines jsonb)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare cfg jsonb; history jsonb; line jsonb; qty numeric; cost numeric; target uuid;
  nchem integer := 0; nparts integer := 0;
begin
  select coalesce(settings,'{}'::jsonb) into strict cfg from organizations where id=p_org for update;
  history := coalesce(cfg->'pool360ImportHistory','[]'::jsonb);
  if exists (select 1 from jsonb_array_elements(history) h where h->>'hash'=p_hash) then
    return jsonb_build_object('skipped',true);
  end if;
  for line in select value from jsonb_array_elements(p_lines) loop
    qty := (line->>'quantity')::numeric; cost := (line->>'cost')::numeric;
    if qty is null or qty<=0 or cost is null or cost<0 or nullif(trim(line->>'name'),'') is null then
      raise exception 'Invalid product line';
    end if;
    if (line->>'chemical')::boolean then
      select id into target from chemical_inventory where org_id=p_org and lower(name)=lower(line->>'name')
        and lower(unit)=lower(line->>'unit') order by id limit 1 for update;
      if target is null then
        insert into chemical_inventory(org_id,name,category,quantity,unit,cost_per_unit,supplier)
          values(p_org,line->>'name',line->>'category',qty,line->>'unit',cost,'Pool360/SCP');
      else
        update chemical_inventory set quantity=coalesce(quantity,0)+qty,cost_per_unit=cost where id=target;
      end if;
      nchem := nchem+1;
    else
      select id into target from wear_items where org_id=p_org and lower(name)=lower(line->>'name')
        and lower(coalesce(unit,'each'))=lower(line->>'unit') order by id limit 1 for update;
      if target is null then
        insert into wear_items(org_id,name,price,stock_quantity,item_type,unit,product_code,supplier)
          values(p_org,line->>'name',cost,qty,line->>'type',line->>'unit',line->>'code','Pool360/SCP');
      else
        update wear_items set stock_quantity=coalesce(stock_quantity,0)+qty,price=cost,
          item_type=line->>'type',product_code=line->>'code',supplier='Pool360/SCP' where id=target;
      end if;
      nparts := nparts+1;
    end if;
  end loop;
  update organizations set settings=jsonb_set(cfg,'{pool360ImportHistory}',history ||
    jsonb_build_array(jsonb_build_object('hash',p_hash,'date',now(),'itemCount',nchem+nparts))) where id=p_org;
  return jsonb_build_object('imported',jsonb_build_object('chemicals',nchem,'wearItems',nparts));
end $$;
revoke all on function public.apply_pool360_receipt(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.apply_pool360_receipt(uuid,text,jsonb) to service_role;
