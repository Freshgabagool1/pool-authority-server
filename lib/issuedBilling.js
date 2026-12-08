const express = require('express');
const {
  isDeepStrictEqual
} = require('node:util');
const {
  createHash
} = require('node:crypto');
const {
  openBalance,
  paymentIdOf
} = require('./paymentAllocation');
const {
  ledgerKeysFor
} = require('./ledger');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cents = value => Math.round(Number(value) * 100);
const fail = message => {
  throw Object.assign(new Error(message), {
    review: true
  });
};
async function read(query) {
  const {
    data,
    error
  } = await query;
  if (error) throw Object.assign(new Error(error.message), {
    code: error.code
  });
  return data;
}
function validateMembers(rows, members, ledger) {
  if (!rows.length || rows.length !== members.length || new Set(rows.map(r => r.customer_id)).size !== 1) fail('The selection changed. Reopen the invoice list.');
  for (const row of rows) {
    const selected = members.find(m => m.id === row.id);
    if (selected?.snapshot && !isDeepStrictEqual(selected.snapshot, {
      number: row.invoice_number || '',
      issued: row.invoice_date || null,
      due: row.due_date || null,
      lines: row.line_items || [],
      period: row.metadata?.billingMonth || '',
      label: row.metadata?.monthName || ''
    })) fail('The issued document changed. Refresh the invoices before sharing.');
    const partial = row.metadata?.partialPayment?.received || 0;
    if (!['sent', 'overdue', 'pending', 'partial'].includes(row.status) || row.metadata?.paymentReview || cents(row.amount_paid || 0) !== cents(partial) || Object.keys(ledgerKeysFor(row, null, {})).some(key => ledger?.[key]?.paid) || selected?.cents !== cents(openBalance(row)) || cents(openBalance(row)) <= 0) fail('A balance or payment changed. Review the current invoices.');
  }
}
function linksOn(row) {
  return [...new Set([row.stripe_invoice_id, row.metadata?.statement?.sessionId, ...Object.keys(row.metadata?.statementSessions || {})].filter(Boolean))];
}
// Inspect every page. Deactivation prevents new checkouts, but sessions opened
// before it can still be payable. Expire them and check for in-flight payments.
async function inspectSessions(stripe, id, rows, retire = false) {
  let hasOpen = false;
  const check = async session => {
    if (session.status === 'open') hasOpen = true;
    if (session.payment_status === 'paid') {
      const pid = paymentIdOf(session);
      if (!rows.some(r => r.metadata?.payments?.[pid] || r.stripe_payment_intent === pid)) fail('Stripe has a receipt awaiting reconciliation. Refresh payments and review.');
    } else if (session.status === 'complete') fail('A payment is processing. Review after it settles.');else if (retire && session.status === 'open') {
      const closed = await stripe.checkout.sessions.expire(session.id);
      if (closed.status !== 'expired') fail('An earlier checkout is still open.');
    }
  };
  if (id.startsWith('cs_')) await check(await stripe.checkout.sessions.retrieve(id));else for await (const session of stripe.checkout.sessions.list({
    payment_link: id,
    limit: 100
  })) await check(session);
  return hasOpen;
}
async function priorDestinations(db, stripe, rows, replacing, operationKey) {
  const ids = new Set(rows.map(r => r.id));
  const numbers = new Set(rows.map(r => r.invoice_number));
  const links = new Set(rows.flatMap(linksOn));
  const customer = rows[0].customer_id;
  const processorUrls = new Set();
  for (const r of rows) {
    const url = r.stripe_payment_link;
    if (!url) continue;
    let path;
    try {
      path = new URL(url).pathname;
    } catch {
      fail('Review the stored payment URL.');
    }
    const code = path.match(/^\/(?:pay\/)?([A-Za-z0-9]{8})\/?$/)?.[1];
    if (code) {
      const short = await read(db.from('short_links').select('payment_link_id').eq('code', code).maybeSingle());
      if (!short?.payment_link_id) fail('The old short link has no verified processor destination.');
      links.add(short.payment_link_id);
    } else {
      const embedded = path.match(/\/(plink_[A-Za-z0-9]+)\/?$/)?.[1];
      if (embedded) links.add(embedded);else if (new URL(url).hostname === 'buy.stripe.com') processorUrls.add(url.split(/[?#]/)[0]);else {
        const session = path.match(/\/(cs_(?:live_|test_)?[a-zA-Z0-9]+)\/?$/)?.[1];
        if (!session || new URL(url).hostname !== 'checkout.stripe.com') fail('Review the previous checkout URL first.');
        links.add(session);
      }
    }
  }
  // Earlier individual resends may have overwritten the invoice's current processor ID.
  for await (const link of stripe.paymentLinks.list({
    limit: 100
  })) {
    const meta = link.metadata || {};
    if (link.url && processorUrls.has(link.url.split(/[?#]/)[0]) && meta.customerId === customer) {
      links.add(link.id);
      processorUrls.delete(link.url.split(/[?#]/)[0]);
    }
    if (meta.customerId !== customer || operationKey && meta.operationKey === operationKey) continue;
    if (meta.invoiceId ? ids.has(meta.invoiceId) : numbers.has(meta.invoiceNumber)) links.add(link.id);
    if (link.active && /^STMT-/.test(meta.invoiceNumber || '') && !links.has(link.id)) {
      const group = await read(db.from('invoices').select('id').eq('org_id', rows[0].org_id).eq('customer_id', customer).eq('metadata->statement->>sessionId', link.id).limit(101));
      if (!group.length || group.some(r => ids.has(r.id))) fail('Review another active combined link for this customer.');
    }
  }
  if (processorUrls.size) fail('Could not identify the prior direct payment URL. Review it before replacement.');
  for (const id of links) {
    if (!/^(plink_[a-zA-Z0-9]+|cs_(?:test_|live_)?[a-zA-Z0-9]+)$/.test(id)) fail('Unrecognized prior checkout. Review required.');
    const obj = id.startsWith('cs_') ? await stripe.checkout.sessions.retrieve(id) : await stripe.paymentLinks.retrieve(id);
    if (obj.metadata?.customerId !== customer) fail('The prior checkout has no verified customer match.');
    const hasOpen = await inspectSessions(stripe, id, rows);
    if (replacing && (obj.active || hasOpen)) {
      if (/^STMT-/.test(obj.metadata.invoiceNumber || '')) {
        const membership = rows.find(r => r.metadata?.statement?.sessionId === id)?.metadata.statement.invoiceIds;
        const orgRows = () => db.from('invoices').select('id').eq('org_id', rows[0].org_id).eq('customer_id', customer);
        const historicalMembers = await Promise.all([read(orgRows().eq('stripe_invoice_id', id).limit(101)), read(orgRows().contains('metadata', {
          statementSessions: {
            [id]: true
          }
        }).limit(101)), read(orgRows().eq('metadata->statement->>sessionId', id).limit(101))]);
        if (historicalMembers.flat().some(r => !ids.has(r.id))) fail('An earlier statement includes additional invoices. Review the full group.');
        if (membership !== undefined) {
          if (!Array.isArray(membership) || !membership.length || membership.some(i => !ids.has(i))) fail('Select every invoice on the earlier shared statement.');
        } else {
          // Reissuing a legacy statement replaced its snapshot but retained one
          // history marker per invoice. Stripe kept the original invoice count.
          const declaredCount = /^Account statement \(([1-9]\d*) invoices?\)$/.exec(obj.metadata.description || '');
          const markedIds = new Set(historicalMembers[1].map(r => r.id));
          if (!declaredCount || markedIds.size !== Number(declaredCount[1]) ||
              historicalMembers.flat().some(r => !markedIds.has(r.id))) {
            fail('Cannot confirm every invoice on the previous statement from its history and Stripe invoice count.');
          }
        }
      } else if (obj.metadata.invoiceId) {
        if (!ids.has(obj.metadata.invoiceId)) fail('The old checkout belongs to another invoice.');
      } else {
        if (!numbers.has(obj.metadata.invoiceNumber)) fail('The old checkout belongs to another invoice.');
        const matching = await read(db.from('invoices').select('id').eq('org_id', rows[0].org_id).eq('customer_id', customer).eq('invoice_number', obj.metadata.invoiceNumber).limit(2));
        if (matching.length !== 1 || !ids.has(matching[0].id)) fail('The earlier invoice number is ambiguous.');
      }
    }
  }
  return [...links].sort();
}
async function retirePrevious(stripe, links, rows) {
  for (const id of links) {
    if (id.startsWith('plink_')) {
      const old = await stripe.paymentLinks.retrieve(id);
      if (old.active) await stripe.paymentLinks.update(id, {
        active: false
      });
      if ((await stripe.paymentLinks.retrieve(id)).active) fail('The previous payment link is still active. Replacement paused.');
    }
    await inspectSessions(stripe, id, rows, true);
    if (await inspectSessions(stripe, id, rows)) fail('A previous checkout is still open. Replacement paused.');
  }
}
async function verifyCandidate(stripe, id, total, key) {
  const link = await stripe.paymentLinks.retrieve(id);
  const lines = await stripe.paymentLinks.listLineItems(id, {
    limit: 2
  });
  const line = lines.data[0];
  if (!link.active || !link.url || link.metadata?.operationKey !== key || lines.has_more || lines.data.length !== 1 || line.currency !== 'usd' || line.amount_total !== total || line.quantity !== 1) fail('Checkout amount, currency or status changed. Review before sharing.');
  return link;
}
// Protect issued invoices from selection in an unrelated individual checkout.
async function individualCheckoutGuard(db, body, userId) {
  if (/^STMT-/.test(body.invoiceNumber || '')) fail('Use Combined Statement to review and prepare this checkout.');
  if (!db || !(body.invoiceId || body.invoiceNumber)) return;
  const profile = await read(db.from('profiles').select('org_id').eq('id', userId).single());
  let query = db.from('invoices').select('id,total,amount_paid,status,metadata,customer_id').eq('org_id', profile.org_id);
  query = body.invoiceId ? query.eq('id', body.invoiceId) : query.eq('invoice_number', body.invoiceNumber);
  const rows = await read(query.limit(2));
  if (!rows.length) {
    if (body.invoiceId) fail('This invoice has not synced to the organization yet.');
    return;
  }
  if (rows.length !== 1) fail('Review the invoice number before preparing payment.');
  const row = rows[0];
  if (row.metadata?.statement?.sessionId || row.metadata?.billingCorrection) fail('Prepare the payment link in Combined Statement for this invoice.');
  const pending = await read(db.from('billing_operations').select('state').eq('org_id', profile.org_id).in('state', ['pending', 'retiring']).contains('members', JSON.stringify([row.id])).limit(1));
  if (pending.length) fail('A statement replacement is in progress.');
  if (body.customerId && String(row.customer_id) !== String(body.customerId)) fail('Review the invoice customer.');
  if (row.status === 'paid' || row.status === 'void' || cents(openBalance(row)) !== cents(body.amount)) fail('The invoice balance changed. Review it before requesting payment.');
  return {
    id: row.id,
    org: profile.org_id
  };
}
async function candidateDestination(db, link) {
  const op = await read(db.from('billing_operations').select('*').eq('operation_key', link.metadata.operationKey).eq('customer_id', link.metadata.customerId).eq('state', 'ready').maybeSingle());
  if (!op || op.result.sessionId !== link.id) return {
    kind: 'updating'
  };
  const rows = await read(db.from('invoices').select('*').eq('org_id', op.org_id).in('id', op.members));
  if (rows.length === op.members.length && rows.every(r => r.status === 'paid')) return {
    kind: 'paid'
  };
  const ledger = await read(db.from('organizations').select('paid_invoices').eq('id', op.org_id).single());
  try {
    validateMembers(rows, op.members.map(id => ({
      id,
      cents: cents(op.result.allocations[id])
    })), ledger.paid_invoices);
  } catch {
    return {
      kind: 'updating'
    };
  }
  if (!link.active || rows.some(r => r.stripe_invoice_id !== link.id)) return {
    kind: 'updating'
  };
  return {
    kind: 'redirect',
    url: link.url
  };
}
async function retireChangedStatements(db, stripe, invoiceIds) {
  if (!invoiceIds?.length) return;
  const rows = await read(db.from('invoices').select('id,metadata,stripe_invoice_id,org_id,customer_id').in('id', invoiceIds));
  for (const id of new Set(rows.filter(r => r.metadata?.statement?.operationKey).map(r => r.stripe_invoice_id).filter(Boolean))) {
    const link = await stripe.paymentLinks.retrieve(id);
    if (!link.metadata?.operationKey) continue;
    const destination = await candidateDestination(db, link);
    if (destination.kind === 'redirect') continue;
    const members = await read(db.from('invoices').select('*').eq('customer_id', link.metadata.customerId).eq('stripe_invoice_id', id));
    await retirePrevious(stripe, [id], members);
  }
}
function createIssuedBillingRoutes({
  db,
  stripe,
  authenticateUser,
  publicPayBase
}) {
  const router = express.Router();
  router.use(authenticateUser);
  router.post('/:action', async (req, res) => {
    try {
      const {
        action
      } = req.params;
      if (!['preview', 'credit', 'replace', 'verify'].includes(action)) return res.sendStatus(404);
      const profile = await read(db.from('profiles').select('org_id,role,is_active').eq('id', req.user.id).maybeSingle());
      if (!profile?.org_id || profile.is_active === false || !['owner', 'admin'].includes(profile.role)) return res.sendStatus(403);
      const {
        members,
        version,
        creditCents,
        reason
      } = req.body;
      if (!Array.isArray(members) || !members.length || members.length > 100 || members.some(m => !/^[a-f0-9-]{36}$/i.test(m.id) || !Number.isSafeInteger(m.cents))) fail('Choose valid invoice balances.');
      const org = profile.org_id;
      const rows = await read(db.from('invoices').select('*').eq('org_id', org).in('id', members.map(m => m.id)).order('id'));
      const creditKey = hash([org, 'credit', members.map(m => m.id), version, creditCents, reason]);
      if (action === 'credit') {
        const prior = await read(db.from('billing_operations').select('operation_key').eq('org_id', org).eq('operation_key', creditKey).maybeSingle());
        if (prior) return res.json({
          saved: true
        });
      }
      const ledger = await read(db.from('organizations').select('paid_invoices').eq('id', org).single());
      validateMembers(rows, members, ledger.paid_invoices);
      const current = hash(rows);
      if (action === 'preview') {
        const r = rows[0];
        return res.json({
          version: current,
          snapshot: {
            invoiceNumber: r.invoice_number,
            invoiceDate: r.invoice_date,
            dueDate: r.due_date,
            lineItems: r.line_items,
            total: r.total,
            metadata: r.metadata,
            stripePaymentLink: r.stripe_payment_link
          }
        });
      }
      if (!stripe) fail('Stripe receipt verification is unavailable.');
      const total = members.reduce((s, m) => s + m.cents, 0);
      const existing = rows[0].metadata?.statement;
      if (action !== 'credit' && existing?.operationKey && existing.invoiceIds.length === rows.length && rows.every(r => r.metadata?.statement?.operationKey === existing.operationKey && r.stripe_invoice_id === existing.sessionId && cents(existing.amounts[r.id]) === cents(openBalance(r)))) {
        await verifyCandidate(stripe, existing.sessionId, total, existing.operationKey);
        await inspectSessions(stripe, existing.sessionId, rows);
        const operation = await read(db.from('billing_operations').select('prior_links').eq('org_id', org).eq('operation_key', existing.operationKey).eq('state', 'ready').single());
        for (const previous of operation.prior_links) {
          if (previous.startsWith('plink_') && (await stripe.paymentLinks.retrieve(previous)).active) fail('An earlier checkout is still active. Review before sharing.');
          await inspectSessions(stripe, previous, rows);
        }
        return res.json({
          paymentUrl: rows[0].stripe_payment_link,
          sessionId: existing.sessionId,
          totalCents: total
        });
      }
      if (action === 'verify') fail('Prepare the payment link for this selection first.');
      if (current !== version) fail('An invoice changed. Open a fresh preview.');
      const customer = rows[0].customer_id;
      const key = action === 'credit' ? creditKey : hash([org, 'statement', current]);
      const rpc = (step, links, data) => read(db.rpc('issued_billing_write', {
        p_org: org,
        p_actor: req.user.id,
        p_customer: customer,
        p_key: key,
        p_action: step,
        p_rows: rows,
        p_links: links,
        p_data: data
      }));
      const links = await priorDestinations(db, stripe, rows, action === 'replace', key);
      if (action === 'credit') {
        const row = rows[0],
          meta = row.metadata || {};
        if (rows.length !== 1 || !['recurring', 'monthly', 'monthly-invoice', 'recurring-invoice', 'migrated-monthly'].includes(meta.type) || !Number.isSafeInteger(creditCents) || creditCents <= 0 || creditCents >= total || typeof reason !== 'string' || !reason.trim() || reason.length > 250 || !Array.isArray(row.line_items) || cents(row.total) !== row.line_items.reduce((s, l) => s + cents(l.amount ?? l.total ?? (l.quantity ?? 1) * (l.price ?? l.rate ?? 0)), 0)) fail('Review the issued lines, amount and credit reason.');
        await rpc('credit', links, {
          creditCents,
          reason: reason.trim()
        });
        return res.json({
          saved: true
        });
      }
      await rpc('reserve', links, {});
      const op = await read(db.from('billing_operations').select('created_at,prior_links,result').eq('org_id', org).eq('operation_key', key).single());
      if (Date.now() - Date.parse(op.created_at) > 23 * 3600000) fail('An earlier replacement needs manual checkout review.');
      await retirePrevious(stripe, [...new Set([...links, ...op.prior_links])], rows);
      const price = await stripe.prices.create({
        currency: 'usd',
        unit_amount: total,
        product_data: {
          name: 'Pool Authority account statement'
        }
      }, {
        idempotencyKey: key + '-price'
      });
      const candidate = await stripe.paymentLinks.create({
        line_items: [{
          price: price.id,
          quantity: 1
        }],
        restrictions: {
          completed_sessions: {
            limit: 1
          }
        },
        metadata: {
          customerId: customer,
          invoiceNumber: 'STMT-' + key.slice(0, 12),
          operationKey: key
        }
      }, {
        idempotencyKey: key + '-link'
      });
      const result = {
        paymentUrl: publicPayBase(req) + '/pay/invoice/' + candidate.id,
        sessionId: candidate.id,
        totalCents: total
      };
      try {
        await verifyCandidate(stripe, candidate.id, total, key);
        await rpc('publish', links, result);
      } catch (error) {
        // A lost response can follow a successful commit. Fence other publishers
        // before disabling the candidate, and never disable a committed checkout.
        const stopped = await read(db.from('billing_operations').update({
          state: 'retiring',
          result: {
            ...result,
            allocations: op.result.allocations
          }
        }).eq('org_id', org).eq('operation_key', key).eq('state', 'pending').select('state'));
        if (stopped.length) {
          await retirePrevious(stripe, [candidate.id], rows);
          await read(db.from('billing_operations').update({
            state: 'cancelled'
          }).eq('org_id', org).eq('operation_key', key).eq('state', 'retiring'));
        } else {
          const committed = await read(db.from('billing_operations').select('state,result').eq('org_id', org).eq('operation_key', key).single());
          if (committed.state === 'ready' && committed.result.sessionId === candidate.id) return res.json(committed.result);
        }
        throw error;
      }
      return res.json(result);
    } catch (error) {
      console.error('Issued billing operation:', error.message);
      res.status(error.review ? 409 : 503).json({
        error: error.review ? error.message : 'Billing could not confirm this operation. Reopen the preview and review payment status before sharing.'
      });
    }
  });
  return router;
}
module.exports = {
  createIssuedBillingRoutes,
  individualCheckoutGuard,
  candidateDestination,
  retireChangedStatements,
  validateMembers,
  inspectSessions,
  retirePrevious,
  verifyCandidate,
  priorDestinations
};
