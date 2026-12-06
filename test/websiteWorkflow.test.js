const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { randomUUID, createHash } = require('node:crypto');

async function main() {
  const db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
    create schema auth;create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('test.user_id',true),'')::uuid $$;`);
  const schemas = require('./fixtures/website-schema.json');
  // Reconstruct the actual column types, not production data. FKs used by the new migration remain real.
  for (const table of ['profiles','customers','quotes','one_time_jobs','v2_leads']) {
    const spec = schemas[table];
    const cols = Object.entries(spec.properties).map(([name, prop]) => {
      const type = prop.format || (prop.type === 'integer' ? 'integer' : 'text');
      const def = name === 'id' ? ' primary key default gen_random_uuid()' : ['created_at','updated_at'].includes(name) ? ' default now()' : '';
      return `"${name}" ${type}${def}`;
    });
    await db.exec(`create table public.${table}(${cols.join(',')});`);
  }
  const sql = fs.readFileSync(path.join(__dirname, '../migrations/website-crm.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(sql); // deployment is repeatable
  const org = '2067852e-f0d9-40a8-9553-7043ed13999d', otherOrg = randomUUID();
  const admin = randomUUID(), other = randomUUID(), tech = randomUUID();
  for (const [id, tenant, role] of [[admin,org,'admin'],[other,otherOrg,'admin'],[tech,org,'tech']]) {
    await db.query('insert into auth.users values ($1)', [id]);
    await db.query('insert into profiles(id,org_id,role,is_active) values($1,$2,$3,true)', [id,tenant,role]);
  }
  const user = id => db.query("select set_config('test.user_id',$1,false)", [id]);
  const request = randomUUID();
  const payload = { name:'Integration fixture',email:'fixture@example.invalid',phone:'3155550100',town:'Manlius',address:'Synthetic fixture only',service:'Pool opening',poolType:'Inground',message:'Please review our opening request.',
    intake:{kind:'quote_calculator',preferredDate:'2099-05-01',estimatedTotal:425,details:{spa_type:'spillover',waterfall_count:0,customer_comments:'Fixture'}},
    attribution:{page:'/services/pool-openings',consent:true,source:'google',medium:'cpc',campaign:'spring'} };
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const submit = () => db.query('select website_submit_inquiry($1,$2,$3)',[request,hash,payload]);
  await submit(); await submit();
  let lead = (await db.query("select * from v2_leads where metadata->>'request_id'=$1",[request])).rows[0];
  assert.equal((await db.query('select count(*)::int from v2_leads')).rows[0].count,1);
  assert.equal(lead.requested_service,'Pool opening'); assert.equal(Number(lead.estimated_total),425);
  assert.equal(lead.utm_campaign,'spring'); assert.equal(new Date(lead.preferred_service_date).toISOString().slice(0,10),'2099-05-01');
  assert.equal(lead.reviewed_at,null); assert.equal(lead.job_id,null);
  await assert.rejects(db.query('select website_submit_inquiry($1,$2,$3)',[request,'b'.repeat(64),payload]),/conflict/i);
  await db.query('select website_mark_email_sent($1,$2,$3)',[request,hash,'synthetic-receipt']);
  assert.equal((await db.query('select notification_status from v2_leads')).rows[0].notification_status,'accepted');
  const action = async (name, data={}) => (await db.query('select crm_lead_action($1,$2,$3) as lead',[lead.id,name,data])).rows[0].lead;
  await user(tech); await assert.rejects(action('create_customer'),/Administrator/);
  await user(other); await assert.rejects(action('create_customer'),/not found/);
  await user(admin);
  await assert.rejects(action('schedule',{date:'2099-05-01'}),/approval/);
  await action('review'); await assert.rejects(action('schedule',{date:'2099-05-01'}),/approval/);
  lead = await action('create_customer'); const customerId = lead.customer_id;
  assert.equal((await action('create_customer')).customer_id,customerId);
  assert.equal((await db.query('select pool_gallons from customers where id=$1',[customerId])).rows[0].pool_gallons,null);
  const foreignCustomer = randomUUID();await db.query('insert into customers(id,org_id,name) values($1,$2,$3)',[foreignCustomer,otherOrg,'Foreign fixture']);
  const request2=randomUUID();await db.query('select website_submit_inquiry($1,$2,$3)',[request2,hash,payload]);
  const lead2=(await db.query("select id from v2_leads where metadata->>'request_id'=$1",[request2])).rows[0].id;
  await assert.rejects(db.query('select crm_lead_action($1,$2,$3)',[lead2,'link_customer',{customer_id:foreignCustomer}]),/not found/);
  await assert.rejects(db.query('select crm_lead_action($1,$2,$3)',[lead2,'create_customer',{}]),/matching customer/);
  await assert.rejects(action('update',{assigned_to:other}),/assignee/);
  await action('update',{next_follow_up_at:'2099-04-01T14:00:00Z',assigned_to:admin});
  await action('activity',{channel:'call',summary:'Discussed preferred date; no approval yet.'});
  assert.equal((await db.query("select count(*)::int from customer_communications where provider='manual'")).rows[0].count,1);
  lead = await action('draft_quote');assert.ok(lead.quote_id);
  assert.equal((await action('draft_quote')).quote_id,lead.quote_id);
  assert.equal((await db.query('select status from quotes where id=$1',[lead.quote_id])).rows[0].status,'draft');
  await assert.rejects(action('approve',{price:'',note:'Approved by phone'}),/total/);
  await assert.rejects(action('approve',{price:'425',note:''}),/Record/);
  await action('approve',{price:'450.00',note:'Synthetic approval recorded by phone for the agreed scope.'});
  await assert.rejects(action('schedule',{date:'2020-01-01'}),/future/);
  await assert.rejects(action('schedule',{date:'2099-05-02',job_assigned_to:other}),/active team member/);
  lead=await action('schedule',{date:'2099-05-02',time:'09:30',job_assigned_to:tech});
  const again=await action('schedule',{date:'2099-05-03',time:'10:00'});assert.equal(lead.job_id,again.job_id);
  const job=(await db.query('select * from one_time_jobs where id=$1',[lead.job_id])).rows[0];
  assert.equal(job.assigned_tech,tech); assert.equal(lead.assigned_to,admin);
  assert.equal(new Date(job.date).toISOString().slice(0,10),'2099-05-02');assert.equal(Number(job.price),450);assert.equal(job.job_type,'opening');
  assert.equal((await db.query('select count(*)::int from one_time_jobs')).rows[0].count,1);
  await assert.rejects(action('approve',{price:'500',note:'Changed after job'}),/already linked/);
  const email=randomUUID();
  const prepare=actor=>db.query('select crm_prepare_lead_email($1,$2,$3,$4,$5,$6) as email',[email,actor,lead.id,'Fixture subject','Fixture message',hash]);
  await assert.rejects(prepare(tech),/Administrator/);await assert.rejects(prepare(other),/unavailable/);
  const first=(await prepare(admin)).rows[0].email;assert.equal(first.to_address,'fixture@example.invalid');
  assert.equal((await prepare(admin)).rows[0].email.id,first.id);
  await db.query('select crm_accept_lead_email($1,$2)',[email,'provider-fixture']);
  await db.query('select crm_accept_lead_email($1,$2)',[email,'provider-fixture']);
  assert.equal((await db.query("select count(*)::int from customer_communications where provider='resend'")).rows[0].count,1);
  const privilege=(await db.query("select has_function_privilege('anon','public.crm_lead_action(uuid,text,jsonb)','EXECUTE') as anonymous,has_function_privilege('authenticated','public.crm_prepare_lead_email(uuid,uuid,uuid,text,text,text)','EXECUTE') as email_send")).rows[0];
  assert.equal(privilege.anonymous,false);assert.equal(privilege.email_send,false);
  await db.close();console.log('PASS isolated PostgreSQL: repeatable migration, structured intake, dedupe, tenant/role denial, customer matching, approval gate, atomic quote/job conversion and email receipts. No production data or email.');
}
main().catch(e=>{console.error(e);process.exit(1);});
