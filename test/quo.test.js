const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { CRM_ORG, VERSION, activity, handler } = require('../lib/quo');
const { createOffice, NUMBER, ENDPOINT } = require('../lib/quoOffice');

const key = 'whsec_' + Buffer.alloc(32, 8).toString('base64');
const config = { key, orgId: 'ORtest', phoneNumberId: 'PNtest', number: NUMBER, hookId: '7' };
const at = '2026-12-01T14:00:00Z';
function event(type, id, resource, context = {}) {
  return { type, id, apiVersion: VERSION, createdAt: at, data: {
    resource, context: { orgId: config.orgId, phoneNumberId: config.phoneNumberId, ...context }
  } };
}
function sms(id, phone) {
  return event('message.received', 'EV' + id,
    { id, direction: 'incoming', text: 'Can you close our pool?', status: 'received', createdAt: at },
    { senderIdentifier: phone, recipientIdentifiers: [NUMBER] });
}

test('enrollment verifies the exact line, stores only the signing data and resumes after activation failure', async () => {
  let saved = null, creates = 0, patches = 0;
  const hook = { id: '7', orgId: 'ORtest', url: ENDPOINT, resourceIds: ['PNtest'] };
  const db = { async rpc(name, args) {
    if (name === 'quo_save_office_connection') saved = args.p_config;
    return { data: saved };
  } };
  const office = createOffice(db, async (url, options) => {
    assert.equal(options.headers.Authorization, 'fixture-api-key');
    assert.equal(options.headers['Quo-Api-Version'], VERSION);
    let data;
    if (url.includes('phone-numbers?')) data = [{ id: 'PNtest', phoneNumber: NUMBER }];
    else if (options.method === 'GET') data = creates ? [hook] : [];
    else if (options.method === 'POST') {
      creates++; const b = JSON.parse(options.body);
      assert.equal(b.status, 'disabled'); assert.deepEqual(b.resourceIds, ['PNtest']);
      data = { ...hook, key };
    } else {
      assert.equal(saved.key, key);
      if (++patches === 1) return { ok: false, status: 503 };
      data = { ...hook, status: 'enabled' };
    }
    return { ok: true, json: async () => ({ data }) };
  });
  await assert.rejects(office.connect('fixture-api-key'));
  assert.equal(saved.enabled, false);
  assert.deepEqual(await office.connect('fixture-api-key'), { configured: true, number: NUMBER });
  assert.equal(creates, 1); assert.equal(JSON.stringify(saved).includes('fixture-api-key'), false);
});

test('signed delivery is scoped to the enrolled workspace and line, and retries database failures', async () => {
  let count = 0;
  const receive = handler({ async rpc() { count++; return { error: count === 1 ? { code: 'fixture' } : null }; } }, { read: async () => config });
  async function post(e, age = 0, corrupt = false) {
    const raw = Buffer.from(JSON.stringify(e)), ts = String(Math.floor(Date.now() / 1000) - age);
    const digest = createHmac('sha256', Buffer.from(key.slice(6), 'base64')).update('test.' + ts + '.').update(raw).digest('base64');
    const res = { sendStatus: n => n, status: n => ({ json: () => n }) };
    return receive({ body: raw, headers: { 'webhook-id': 'test', 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + (corrupt ? '' : digest) } }, res);
  }
  const e = sms('AC1', '+13155550101');
  assert.equal(await post(e, 0, true), 401); assert.equal(await post(e, 600), 401);
  assert.equal(await post({ ...e, data: { ...e.data, context: { ...e.data.context, orgId: 'ORother' } } }), 204);
  assert.equal(count, 0); assert.equal(await post(e), 503); assert.equal(await post(e), 204);
  e.data.context.recipientIdentifiers.push('+13155550100');
  assert.equal(activity(e).phone, null);
});

test('Postgres matches contacts, merges call details, deduplicates leads and enforces access', async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('test.user_id',true),'')::uuid $$;");
    const schemas = require('./fixtures/website-schema.json');
    for (const table of ['profiles','customers','quotes','one_time_jobs','v2_leads']) {
      const cols = Object.entries(schemas[table].properties).map(([n,p]) => '"' + n + '" ' + (p.format || (p.type === 'integer' ? 'integer' : 'text')) + (n === 'id' ? ' primary key default gen_random_uuid()' : ''));
      await db.exec('create table ' + table + '(' + cols.join(',') + ')');
    }
    const migration = name => fs.readFileSync(path.join(__dirname, '../migrations', name + '.sql'), 'utf8');
    await db.exec(migration('website-crm'));
    // Vault's encrypted storage is supplied by Supabase in production.
    await db.exec('create schema vault;create table vault.decrypted_secrets(id uuid default gen_random_uuid(),name text,decrypted_secret text);');
    await db.exec(migration('quo-communications'));
    const uid = randomUUID(), tech = randomUUID(), other = randomUUID(), customer = randomUUID();
    await db.query("insert into profiles(id,org_id,role,is_active) values($1,$2,'owner',true),($3,$2,'tech',true)", [uid,CRM_ORG,tech]);
    await db.query("insert into customers(id,org_id,alt_phone) values($1,$2,'(315) 555-0101'),(gen_random_uuid(),$3,'3155550101')", [customer,CRM_ORG,other]);
    const save = e => db.query('select record_quo_activity($1,$2)', [CRM_ORG, activity(e)]);
    const get = async id => (await db.query('select * from customer_communications where external_activity_id=$1', [id])).rows[0];
    const call = event('call.completed','EVcall',{ id:'ACcall', direction:'incoming', status:'unanswered',duration:0,createdAt:at },{participants:{workspace:[NUMBER],external:['+13155550101']}});
    const transcript = event('call.transcript.completed','EVtrans',{callId:'ACcall',processingStatus:'completed',dialogue:[{identifier:'Caller',content:'Please call back'}]});
    await save(transcript); await save(call); await save(call);
    let row = await get('ACcall');
    assert.equal(row.customer_id,customer);assert.equal(row.transcript,'Caller: Please call back');assert.equal(row.follow_up_status,'open');
    await db.query("update customer_communications set follow_up_status='done' where id=$1",[row.id]);
    await save(event('call.summary.completed','EVsum',{callId:'ACcall',processingStatus:'completed',summary:['Needs a call'],nextSteps:['Return call']}));
    row=await get('ACcall');assert.equal(row.summary,'Needs a call');assert.equal(row.follow_up_status,'done');
    await db.query("select set_config('test.user_id',$1,false)",[uid]);
    const leadFor = id => db.query('select quo_create_phone_lead($1) as id',[id]);
    await save(sms('AC2','+13155550202')); await save(sms('AC3','+13155550202'));
    const msg=await get('AC2'); const lead=(await leadFor(msg.id)).rows[0].id;
    assert.equal((await leadFor(msg.id)).rows[0].id,lead);
    assert.equal((await leadFor((await get('AC3')).id)).rows[0].id,lead);
    await db.query("insert into customers(id,org_id,phone) values(gen_random_uuid(),$1,'3155550101')",[CRM_ORG]);
    await save(sms('ACambiguous','+13155550101'));
    const ambiguous=await get('ACambiguous');assert.equal(ambiguous.customer_id,null);
    await assert.rejects(leadFor(ambiguous.id),/matching customer/);
    await db.query("select set_config('test.user_id',$1,false)",[tech]);
    await assert.rejects(leadFor(msg.id),/Administrator/);
    assert.equal((await db.query("select has_function_privilege('authenticated','quo_office_connection()','execute') as allowed")).rows[0].allowed,false);
    await db.exec("grant usage on schema auth to authenticated;grant select on customer_communications,profiles to authenticated;set role authenticated;");
    assert.equal((await db.query('select count(*)::int as n from customer_communications')).rows[0].n,0);
  } finally { await db.close(); }
});
