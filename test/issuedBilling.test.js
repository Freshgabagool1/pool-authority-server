// Local HTTP, real PostgreSQL functions and a fake payment processor. No customer data.
const assert = require('node:assert/strict');
const {
  randomUUID
} = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const {
  PGlite
} = require('@electric-sql/pglite');
const {
  settleCheckoutSession
} = require('../lib/settlePayment');
const {
  createIssuedBillingRoutes,
  candidateDestination,
  individualCheckoutGuard,
  retireChangedStatements
} = require('../lib/issuedBilling');
function dbClient(pg) {
  return {
    from(table) {
      let params = [],
        criteria = [],
        ordering = '',
        limit = '',
        patch = null,
        single = false;
      const bind = v => {
        params.push(typeof v === 'object' ? JSON.stringify(v) : v);
        return '$' + params.length;
      };
      const query = {
        select() {
          return this;
        },
        eq(field, v) {
          criteria.push((field === 'metadata->statement->>sessionId' ? "metadata#>>'{statement,sessionId}'" : field) + '=' + bind(v));
          return this;
        },
        in(field, vs) {
          criteria.push(field + ' in (' + vs.map(bind).join(',') + ')');
          return this;
        },
        contains(field, v) {
          criteria.push(field + ' @> ' + bind(v) + '::jsonb');
          return this;
        },
        order(field) {
          ordering = ' order by ' + field;
          return this;
        },
        limit(n) {
          limit = ' limit ' + n;
          return this;
        },
        update(value) {
          patch = value;
          return this;
        },
        single() {
          single = true;
          return this;
        },
        maybeSingle() {
          single = true;
          return this;
        },
        async then(ok, bad) {
          try {
            const where = criteria.length ? ' where ' + criteria.join(' and ') : '';
            const sql = patch ? 'with changed as (update ' + table + ' set ' + Object.entries(patch).map(([k, v]) => k + '=' + bind(v)).join(',') + where + ' returning *) select to_jsonb(changed) obj from changed' : 'select to_jsonb(t) obj from ' + table + ' t' + where + ordering + limit;
            const data = (await pg.query(sql, params)).rows.map(r => r.obj);
            return ok({
              data: single ? data[0] || null : data
            });
          } catch (e) {
            return ok({
              error: e
            });
          }
        }
      };
      return query;
    },
    async rpc(name, params) {
      try {
        const args = Object.values(params).map(v => typeof v === 'object' ? JSON.stringify(v) : v);
        const q = await pg.query('select ' + name + '(' + args.map((_, i) => '$' + (i + 1)).join(',') + ') result', args);
        return {
          data: q.rows[0].result
        };
      } catch (error) {
        return {
          error
        };
      }
    }
  };
}
async function run() {
  const pg = new PGlite(),
    db = dbClient(pg),
    org = randomUUID(),
    user = randomUUID(),
    customer = randomUUID(),
    ids = [randomUUID(), randomUUID(), randomUUID()];
  const amounts = [32848, 6890, 32032],
    newAmounts = [24848, 6890, 32032],
    asMembers = amounts => ids.map((id, i) => ({
      id,
      cents: amounts[i]
    }));
  const links = new Map(),
    prices = new Map(),
    sessions = new Map();
  let refuseRetirement = false,
    delayedReceipt = false,
    mismatch = false,
    sessionCount = 0,
    created = 0,
    role = 'owner',
    processorCalls = 0,
    beforeMint,
    mail = 0;
  const fake = {
    paymentLinks: {
      async *list() {
        yield* links.values();
      },
      async retrieve(id) {
        assert(links.has(id));
        return {
          ...links.get(id)
        };
      },
      async update(id, patch) {
        if (!refuseRetirement) Object.assign(links.get(id), patch);
        return {
          ...links.get(id)
        };
      },
      async listLineItems(id) {
        return {
          data: [{
            quantity: 1,
            amount_total: links.get(id).amount + (mismatch ? 1 : 0),
            currency: 'usd'
          }]
        };
      },
      async create(body, options) {
        if (beforeMint) await beforeMint();
        const id = 'plink_' + options.idempotencyKey.slice(0, 20);
        if (!links.has(id)) {
          created++;
          links.set(id, {
            id,
            metadata: body.metadata,
            active: true,
            url: '/processor/' + id,
            amount: prices.get(body.line_items[0].price)
          });
        }
        return links.get(id);
      }
    },
    prices: {
      async create(body, options) {
        prices.set(options.idempotencyKey, body.unit_amount);
        return {
          id: options.idempotencyKey
        };
      }
    },
    checkout: {
      sessions: {
        async *list({
          payment_link
        }) {
          processorCalls++;
          for (const s of sessions.values()) if (s.payment_link === payment_link) yield {
            ...s
          };
        },
        async expire(id) {
          sessionCount++;
          const s = sessions.get(id);
          s.status = 'expired';
          if (delayedReceipt) Object.assign(s, {
            status: 'complete',
            payment_status: 'paid',
            payment_intent: 'pi_late'
          });
          return {
            ...s
          };
        }
      }
    }
  };
  const old = 'plink_original';
  links.set(old, {
    id: old,
    active: true,
    metadata: {
      customerId: customer,
      invoiceNumber: 'STMT-original'
    },
    amount: 71770,
    url: '/processor/' + old
  });
  sessions.set('cs_open', {
    id: 'cs_open',
    payment_link: old,
    status: 'open',
    payment_status: 'unpaid'
  });
  let server, base;
  try {
    await pg.exec(`create role anon;create role authenticated;create role service_role;
      create table organizations(id uuid primary key,paid_invoices jsonb,updated_at timestamptz default now());create table profiles(id uuid primary key,org_id uuid,role text,is_active boolean);
      create table short_links(code text,payment_link_id text);
      create table invoices(id uuid primary key,org_id uuid,customer_id uuid,invoice_number text,invoice_date date,due_date date,subtotal numeric,total numeric,
        status text,amount_paid numeric,tax_amount numeric,line_items jsonb,metadata jsonb,stripe_payment_link text,stripe_invoice_id text,stripe_payment_intent text,payment_method text,payment_date timestamptz,created_at timestamptz default now(),updated_at timestamptz default now());`);
    await pg.exec(fs.readFileSync(require.resolve('../migrations/issued-billing.sql'), 'utf8'));
    await pg.query('insert into organizations(id,paid_invoices) values ($1,$2)', [org, '{}']);
    await pg.query('insert into profiles values ($1,$2,$3,true)', [user, org, role]);
    await pg.query('insert into short_links values ($1,$2)', ['oldCode1', old]);
    for (let i = 0; i < ids.length; i++) {
      const month = '2026-0' + (5 + i);
      const lines = i === 0 ? [8, 14, 23, 28].map((d, j) => ({
        serviceId: 'visit' + j,
        date: month + '-' + String(d).padStart(2, '0'),
        quantity: 1,
        price: j === 0 ? 88.48 : 80,
        description: 'Pool Service - 5/' + (d - 1) + '/2026'
      })) : [{
        description: 'Service',
        quantity: 1,
        price: amounts[i] / 100
      }];
      const meta = {
        type: 'recurring',
        billingMonth: month,
        monthName: ['April 2026', 'June 2026', 'July 2026'][i],
        paymentTerms: 'net15',
        serviceIds: lines.map(l => l.serviceId).filter(Boolean),
        statement: {
          sessionId: old,
          invoiceIds: ids
        },
        statementSessions: {
          [old]: true
        }
      };
      await pg.query("insert into invoices(id,org_id,customer_id,invoice_number,invoice_date,due_date,subtotal,total,status,amount_paid,tax_amount,line_items,metadata,stripe_payment_link,stripe_invoice_id) values($1,$2,$3,$4,'2026-06-02','2026-06-17',$5,$5,'sent',0,0,$6,$7,$8,$9)", [ids[i], org, customer, 'TEST-' + i, amounts[i] / 100, JSON.stringify(lines), JSON.stringify(meta), 'https://example.invalid/oldCode1', old]);
    }
    const app = express();
    app.use(express.json());
    app.use('/billing', createIssuedBillingRoutes({
      db,
      stripe: fake,
      authenticateUser: (req, res, next) => {
        req.user = {
          id: user
        };
        next();
      },
      publicPayBase: () => base
    }));
    app.get('/pay/invoice/:id', async (req, res) => {
      const d = await candidateDestination(db, await fake.paymentLinks.retrieve(req.params.id));
      d.kind === 'redirect' ? res.redirect(d.url) : res.status(409).send(d.kind);
    });
    app.get('/processor/:id', (req, res) => {
      const l = links.get(req.params.id);
      res.json({
        merchant: 'Pool Authority fixture',
        cents: l.amount,
        currency: 'usd'
      });
    });
    app.post('/api/send-email', (req, res) => {
      mail++;
      res.sendStatus(200);
    });
    server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = 'http://127.0.0.1:' + server.address().port;
    const post = async (action, members, extras = {}) => {
      const res = await fetch(base + '/billing/' + action, {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          members,
          ...extras
        })
      });
      return {
        status: res.status,
        data: await res.json().catch(() => ({}))
      };
    };
    const may = [asMembers(amounts)[0]];
    const preview = (await post('preview', may)).data;
    assert.equal(preview.snapshot.total, 328.48);
    const credit = {
      version: preview.version,
      creditCents: 8000,
      reason: 'May service rate credit'
    };
    await pg.query("update invoices set metadata=metadata || '{\"paymentReview\":{\"reason\":\"fixture\"}}' where id=$1", [ids[0]]);
    assert.equal((await post('credit', may, credit)).status, 409);
    await pg.query("update invoices set metadata=metadata-'paymentReview' where id=$1", [ids[0]]);
    const retries = await Promise.all([post('credit', may, credit), post('credit', may, credit)]);
    assert(retries.some(r => r.status === 200));
    assert.equal((await post('credit', may, credit)).status, 200);
    const readMay = async () => (await db.from('invoices').select().eq('id', ids[0]).single()).data;
    const m = await readMay();
    assert.equal(m.total, 248.48);
    assert.equal(m.line_items.length, 5);
    assert.equal(m.metadata.billingCorrection.original.total, 328.48);
    assert.equal(m.invoice_number, 'TEST-0');
    assert.equal(m.invoice_date, '2026-06-02');
    assert.equal(m.due_date, '2026-06-17');
    assert.equal(m.metadata.serviceIds.length, 4);
    await assert.rejects(pg.query('update invoices set total=328.48 where id=$1', [ids[0]]));
    assert.equal(created, 0);
    assert(links.get(old).active);
    await pg.exec("set role authenticated");
    await assert.rejects(pg.query('select * from billing_operations'));
    await assert.rejects(pg.query("select issued_billing_write($1,$2,$3,'test','credit','[]','[]','{}')", [org, user, customer]));
    await pg.exec('reset role');
    // The earlier snapshot was replaced. Cross-check its per-invoice history
    // against the invoice count recorded on the original Stripe link.
    const earlier = 'plink_earlier';
    links.set(earlier, { ...links.get(old), id: earlier, metadata: {
      ...links.get(old).metadata, invoiceNumber: 'STMT-earlier', description: 'Account statement (4 invoices)'
    } });
    await pg.query("update invoices set metadata=jsonb_set(metadata, '{statementSessions}', (metadata->'statementSessions') || $1::jsonb) where customer_id=$2", [JSON.stringify({ [earlier]: true }), customer]);
    const all = asMembers(newAmounts),
      version = (await post('preview', all)).data.version;
    assert.equal((await post('verify', all)).status, 409);
    const unconfirmed = await post('replace', all, { version });
    assert.match(unconfirmed.data.error, /history and Stripe invoice count/);
    assert(links.get(earlier).active && links.get(old).active);
    assert.equal(created, 0);
    links.get(earlier).metadata.description = 'Account statement (3 invoices)';
    assert.equal((await post('preview', [{
      ...all[0],
      snapshot: {
        number: 'stale'
      }
    }])).status, 409);
    const sub = [all[0]];
    assert.equal((await post('replace', sub, {
      version: (await post('preview', sub)).data.version
    })).status, 409);
    refuseRetirement = true;
    assert.equal((await post('replace', all, {
      version
    })).status, 409);
    assert.equal(created, 0);
    refuseRetirement = false;
    delayedReceipt = true;
    assert.equal((await post('replace', all, {
      version
    })).status, 409);
    assert.equal(created, 0);
    assert.equal(sessionCount, 1);
    // Reset only the fake processor's late-receipt scenario to exercise the independent unpaid path.
    delayedReceipt = false;
    sessions.delete('cs_open');
    beforeMint = async () => {
      await pg.query("update invoices set metadata=metadata||'{\"paymentReview\":{\"reason\":\"during mint\"}}', updated_at=now() where id=$1", [ids[0]]);
    };
    assert.notEqual((await post('replace', all, {
      version
    })).status, 200);
    assert.equal([...links.values()].filter(l => l.active).length, 0);
    beforeMint = null;
    await pg.query("update invoices set metadata=metadata-'paymentReview',updated_at=now() where id=$1", [ids[0]]);
    const reviewed = (await post('preview', all)).data.version;
    const ready = await post('replace', all, {
      version: reviewed
    });
    assert.equal(ready.status, 200, JSON.stringify(ready));
    assert.equal(links.get(earlier).active, false);
    const repeated = await post('replace', all, {
      version
    });
    assert.equal(repeated.data.paymentUrl, ready.data.paymentUrl);
    assert.equal(created, 2);
    const checked = await post('verify', all);
    assert.equal(checked.data.paymentUrl, ready.data.paymentUrl);
    const landing = await (await fetch(checked.data.paymentUrl)).json();
    assert.deepEqual(landing, {
      merchant: 'Pool Authority fixture',
      cents: 63770,
      currency: 'usd'
    });
    mismatch = true;
    assert.equal((await post('verify', all)).status, 409);
    mismatch = false;
    assert.equal((await readMay()).metadata.statementSessions[old], true);
    const statement = (await readMay()).metadata.statement;
    assert.deepEqual(ids.map(id => Math.round(100 * statement.amounts[id])), newAmounts);
    assert.equal((await post('preview', asMembers(amounts))).status, 409);
    await assert.rejects(individualCheckoutGuard(db, {
      invoiceId: ids[0],
      amount: 248.48
    }, user));
    await pg.query('update organizations set paid_invoices=$1 where id=$2', [JSON.stringify({
      [ids[0]]: {
        paid: true
      }
    }), org]);
    assert.equal((await fetch(checked.data.paymentUrl)).status, 409);
    await pg.query('update organizations set paid_invoices=$1 where id=$2', ['{}', org]);
    const event = {
      id: 'cs_paid',
      payment_intent: 'pi_short',
      payment_link: old,
      payment_status: 'paid',
      amount_total: 2000,
      metadata: {
        invoiceNumber: 'STMT-original'
      }
    };
    const quiet = {
      log() {},
      warn() {},
      error(...args) {
        console.error(...args);
      }
    };
    const settled = await settleCheckoutSession({
      supabase: db,
      session: event,
      log: quiet
    });
    assert(settled.handled && !settled.failed && settled.detail.partial === 1);
    await retireChangedStatements(db, fake, settled.invoiceIds);
    assert.equal(links.get(ready.data.sessionId).active, false);
    assert.equal((await settleCheckoutSession({
      supabase: db,
      session: event,
      log: quiet
    })).duplicate, true);
    const outstanding = await db.from('invoices').select('*').eq('org_id', org);
    assert.equal(outstanding.data.reduce((sum, i) => sum + Math.round(Number(i.amount_paid) * 100), 0), 2000);
    await pg.query("update profiles set role='tech' where id=$1", [user]);
    assert.equal((await post('preview', all)).status, 403);
    assert.equal(mail, 0);
    assert(processorCalls > 0);
    console.log('PASS: reviewed credit, repeats, immutable issued record, busy/paid checkout, overlap, retirement, verified synthetic landing, exact allocations, access control and zero sends.');
  } finally {
    if (server) await new Promise(r => server.close(r));
    await pg.close();
  }
}
run().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
