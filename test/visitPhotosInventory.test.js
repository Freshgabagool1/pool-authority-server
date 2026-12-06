const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const start = source.indexOf('// The report link remains valid');
const end = source.indexOf('// POST /api/process-pool360', start);
const parser = new Function(source.slice(source.indexOf('const categorizePool360Item'), start) +
  '; return {parsePool360Rows, detectPool360Unit}')();
async function check() {
  const [cover] = parser.parsePool360Rows(["1 *GLI-SAFETY 16 X 32 RECT EA 1 1 1 0 125.00 125.00"], {});
  assert.equal(cover.inventoryType, 'equipment');
  assert.equal(cover.shippedQty, 1);
  assert.deepEqual(parser.detectPool360Unit('6/CS 1 GAL', 'CS'), { unit: 'gal', conversionFactor: 6 });
  const id = randomUUID(), secret = randomUUID(), org = randomUUID();
  const photo = { org_id: org, customer_id: randomUUID(), service_id: randomUUID(), photo_type: 'job' };
  photo.file_path = [org, photo.customer_id, photo.service_id, secret + '.jpg'].join('/');
  let handler, signed = 0;
  const db = { from() { return { select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: photo }) }; },
    storage: { from: () => ({ createSignedUrl: async (path, ttl) => {
      assert.equal(path, photo.file_path); assert.equal(ttl, 300); signed++;
      return { data: { signedUrl: 'https://example.test/fixture' } };
    } }) } };
  new Function('app', 'supabase', source.slice(start, end))({ get: (_, fn) => { handler = fn; } }, db);
  const response = { set(){}, sendStatus: n => n, redirect: n => n };
  assert.equal(await handler({params:{ id, secret: randomUUID() }}, response), 404);
  assert.equal(signed, 0);
  assert.equal(await handler({params:{ id, secret }}, response), 302);
  const pg = new PGlite();
  try {
    await pg.exec(`create role anon; create role authenticated; create role service_role;
      create table organizations(id uuid primary key,settings jsonb);
      create table chemical_inventory(id uuid default gen_random_uuid(),org_id uuid,name text,category text,quantity numeric,unit text,cost_per_unit numeric,supplier text);
      create table wear_items(id uuid default gen_random_uuid(),org_id uuid,name text,price numeric,stock_quantity numeric,item_type text,unit text,product_code text,supplier text);`);
    await pg.exec(fs.readFileSync(require.resolve('../migrations/pool360-receipt.sql'),'utf8'));
    await pg.query('insert into organizations values ($1,$2)', [org, {}]);
    const line = { name:'Test product', unit:'gal', quantity:5, cost:1.5, chemical:true };
    const apply = (key, lines) => pg.query('select apply_pool360_receipt($1,$2,$3)', [org,key,JSON.stringify(lines)]);
    await apply('first',[line]); await apply('first',[line]);
    await assert.rejects(apply('second',[line,{ ...line, quantity:-1 }]));
    assert.equal(Number((await pg.query('select sum(quantity) as n from chemical_inventory')).rows[0].n),5);
  } finally { await pg.close(); }
  console.log('PASS pool photo scope, private storage redirect, cover classification, case units, receipt rollback and repeat delivery.');
}
check().catch(e => { console.error(e); process.exitCode = 1; });
