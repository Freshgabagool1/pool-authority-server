const express = require('express');
const { createHash } = require('node:crypto');
const { createWebsiteAnalytics } = require('./websiteAnalytics');
const { createClarityReport } = require('./clarity');
const { CRM_ORG } = require('./quo');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createLeadRoutes({ supabase, authenticateUser, rateLimit, quoOffice, env = process.env, fetcher = fetch }) {
  const router = express.Router();
  const analytics = createWebsiteAnalytics({ env, fetcher });
  const clarity = createClarityReport({ env, fetcher });
  // Prime the shared cache on Render without blocking startup. Only record
  // whether the expected aggregate fields arrived, never values or credentials.
  if (env.RENDER === 'true' && env.CLARITY_API_TOKEN) {
    void clarity().then(result => {
      const fields = Object.keys(result.metrics || {}).filter(key => result.metrics[key] !== null);
      console.info('[Clarity] ' + (result.available ? 'Ready: ' + fields.join(', ') : result.reason));
    }).catch(() => console.warn('[Clarity] Unavailable'));
  }
  router.use(authenticateUser);
  router.use(async (req, res, next) => {
    const { data, error } = await supabase.from('profiles').select('org_id,role,is_active').eq('id', req.user.id).maybeSingle();
    if (error) return res.status(503).json({ error: 'Unable to verify access.' });
    if (!data?.org_id || data.is_active === false || !['owner', 'admin'].includes(data.role)) return res.status(403).json({ error: 'Administrator access required.' });
    req.orgId = data.org_id; next();
  });
  router.get('/quo/status', async (req, res) => {
    if (req.orgId !== require('./quo').CRM_ORG) return res.sendStatus(403);
    try { res.set('Cache-Control', 'no-store').json(await quoOffice.status()); }
    catch { res.status(503).json({ error: 'Unable to check Quo setup.' }); }
  });
  router.post('/quo/connect', rateLimit(3, 60000), async (req, res) => {
    if (req.orgId !== require('./quo').CRM_ORG) return res.sendStatus(403);
    const key = req.body?.apiKey;
    if (typeof key !== 'string' || !key.trim() || key.length > 2048 || /[\r\n]/.test(key)) {
      return res.status(400).json({ error: 'Enter the Quo workspace API key.' });
    }
    try { res.set('Cache-Control', 'no-store').json(await quoOffice.connect(key.trim())); }
    catch (e) { res.status(503).json({ error: e.publicMessage || 'Could not finish connecting Quo. You can retry setup.' }); }
  });
  router.get('/analytics', rateLimit(20, 60000), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const days = Number(req.query.days || 30);
    if (![7, 30, 90].includes(days)) return res.status(400).json({ error: 'Choose 7, 30, or 90 days.' });
    // This Google property belongs to Pool Authority, never another CRM tenant.
    if (req.orgId !== CRM_ORG) return res.status(403).json({ error: 'Analytics is not connected for this organization.' });
    try {
      const report = await analytics(days, req.query.sources);
      if (report.invalid) return res.status(400).json({ error: 'Invalid traffic source selection.' });
      if (report.stale) return res.status(409).json({ error: 'The traffic sources changed. Refresh reports to try again.' });
      res.json(report);
    }
    catch { res.status(503).json({ error: 'Google Analytics reports are temporarily unavailable. Check the Analytics Data API and property Viewer access.' }); }
  });
  router.get('/clarity', rateLimit(20, 60000), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.orgId !== CRM_ORG) return res.status(403).json({ error: 'Clarity is not connected for this organization.' });
    try { res.json(await clarity()); }
    catch { res.status(503).json({ error: 'Clarity is temporarily unavailable.' }); }
  });
  router.get('/:id/email/pending', rateLimit(30, 60000), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!uuid.test(req.params.id)) return res.status(400).json({ error: 'Invalid lead.' });
    const { data, error } = await supabase.from('lead_email_outbox')
      .select('id,subject,body,created_at').eq('org_id', req.orgId).eq('lead_id', req.params.id)
      .eq('status', 'pending').order('created_at', { ascending: true }).limit(1);
    if (error) return res.status(503).json({ error: 'Unable to check unresolved email sends.' });
    return res.json({ pending: data?.[0] || null });
  });
  router.post('/:id/email', rateLimit(10, 60000), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { requestId, subject, body } = req.body || {};
    if (!uuid.test(req.params.id) || !uuid.test(requestId) || typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\r\n]/.test(subject) || typeof body !== 'string' || !body.trim() || body.length > 10000) {
      return res.status(400).json({ error: 'Enter a subject and message.' });
    }
    if (!env.RESEND_API_KEY) return res.status(503).json({ error: 'Email delivery is not configured.' });
    try {
      const hash = createHash('sha256').update(JSON.stringify({ leadId: req.params.id, subject: subject.trim(), body: body.trim() })).digest('hex');
      const { data: email, error } = await supabase.rpc('crm_prepare_lead_email', {
        p_id: requestId, p_actor: req.user.id, p_lead: req.params.id, p_subject: subject.trim(), p_body: body.trim(), p_hash: hash,
      });
      if (error) return res.status(409).json({ error: 'Unable to prepare this email. Refresh the lead and check its email address. If retrying, keep the original message unchanged.' });
      if (email.status === 'accepted') return res.json({ ok: true, status: 'accepted', requestId });
      // Resend retains idempotency keys for 24 hours. Never blindly resend after that window.
      if (Date.now() - Date.parse(email.created_at) >= 23 * 60 * 60 * 1000) return res.status(409).json({ error: 'This send is unresolved and too old to retry safely. Check the email provider before composing another message.' });
      const response = await fetcher('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `crm-lead/${requestId}` },
        body: JSON.stringify({ from: env.EMAIL_FROM || 'Pool Authority <noreply@poolauthoritymail.com>',
          to: [email.to_address], reply_to: 'office@poolauthoritycny.com', subject: email.subject, text: email.body }),
        signal: AbortSignal.timeout(15000),
      });
      const accepted = await response.json();
      if (!response.ok || !accepted.id) throw Error('Email not confirmed');
      const saved = await supabase.rpc('crm_accept_lead_email', { p_id: requestId, p_provider_id: accepted.id });
      if (saved.error) throw Error('Receipt not recorded');
      return res.json({ ok: true, status: 'accepted', requestId });
    } catch {
      return res.status(503).json({ error: 'Delivery could not be confirmed. Retry this same message to safely check or complete the send.', requestId });
    }
  });
  return router;
}
module.exports = { createLeadRoutes };
