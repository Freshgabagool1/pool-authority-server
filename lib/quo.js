const { createHmac, timingSafeEqual } = require('node:crypto');

const VERSION = '2026-03-30';
const CRM_ORG = '2067852e-f0d9-40a8-9553-7043ed13999d';
const EVENTS = [
  'message.received', 'message.delivered', 'message.failed', 'message.undelivered',
  'call.completed', 'call.recording.completed', 'call.summary.completed',
  'call.transcript.completed', 'call.voicemail.completed'
];

function connection(c) {
  try {
    if (/^OR[\w-]+$/.test(c.orgId) && /^PN[\w-]+$/.test(c.phoneNumberId) &&
        typeof c.key === 'string' && /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(c.key) &&
        Buffer.from(c.key.slice(6), 'base64').length >= 16) return c;
  } catch { /* Unconfigured until the office line is connected. */ }
  return null;
}

function signed(headers, raw, key, now = Date.now()) {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'], sig = headers['webhook-signature'];
  if (!Buffer.isBuffer(raw) || typeof id !== 'string' || !id || typeof sig !== 'string' ||
      !/^\d{10}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const digest = createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
    .update(id + '.' + ts + '.').update(raw).digest('base64');
  return sig.split(' ').some(entry => {
    const expected = Buffer.from('v1,' + digest), actual = Buffer.from(entry);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

function httpsUrl(input, onlyQuo = false) {
  try {
    const u = new URL(input);
    if (u.protocol === 'https:' && !u.username && !u.password &&
        (!onlyQuo || u.hostname === 'my.quo.com')) return u.href;
  } catch { /* Missing links are normal. */ }
  return null;
}

// Each event supplies only the fields it owns. The database merges these
// atomically even if a transcript arrives before the call-completed event.
function activity(event) {
  const { type, createdAt, data } = event;
  const r = data.resource, c = data.context;
  const message = type.startsWith('message.'), voicemail = type === 'call.voicemail.completed';
  const candidates = message
    ? (r.direction === 'incoming' && c.recipientIdentifiers?.length === 1 ? [c.senderIdentifier] : r.direction === 'outgoing' ? c.recipientIdentifiers : [])
    : (c.participants?.external?.length ? c.participants.external : voicemail ? [r.direction === 'outgoing' ? r.to : r.from] : []);
  const phones = [...new Set((candidates || []).filter(Boolean))];
  const incoming = r.direction === 'incoming';
  const id = message ? r.id : r.callId || r.id;
  if (typeof id !== 'string' || !id || typeof event.id !== 'string' || !event.id ||
      !Number.isFinite(Date.parse(createdAt))) throw new Error('Malformed event');
  const a = {
    activity: id, event: event.id, type, at: createdAt, channel: message ? 'sms' : 'call',
    conversation: c.conversationId, contact: c.contacts?.ids?.length === 1 ? c.contacts.ids[0] : null,
    phone: phones.length === 1 ? phones[0] : null, phoneNumberId: c.phoneNumberId,
    quoUrl: httpsUrl(data.links?.quo, true)
  };
  if (message || type === 'call.completed' || voicemail) {
    a.direction = incoming ? 'inbound' : r.direction === 'outgoing' ? 'outbound' : null;
    const office = c.participants?.workspace?.[0];
    a.from = message ? c.senderIdentifier : r.from || (incoming ? a.phone : office);
    a.to = message ? c.recipientIdentifiers?.join(', ') : r.to || (incoming ? office : a.phone);
    a.occurred = r.createdAt;
  }
  if (message) {
    a.status = r.status; a.body = r.text; a.subject = incoming ? 'Incoming text' : 'Outgoing text';
    if (incoming) a.followUp = 'Review incoming text';
    if (type === 'message.failed' || type === 'message.undelivered') a.followUp = 'Text delivery failed. Review in Quo.';
  } else if (type === 'call.completed') {
    a.status = r.status; a.subject = incoming ? 'Incoming call' : 'Outgoing call';
    a.duration = r.duration;
    if (incoming && ['unanswered','abandoned','failed'].includes(r.status)) a.followUp = 'Return missed call';
  } else if (voicemail) {
    a.subject = 'Voicemail'; a.voicemail = r.transcript; a.voicemailUrl = httpsUrl(r.recordingUrl);
    if (incoming) a.followUp = 'Review voicemail and return call';
  } else if (type === 'call.recording.completed') {
    a.recordings = (r.recordings || []).map(item => httpsUrl(item.url)).filter(Boolean);
  } else if (type === 'call.summary.completed' && r.processingStatus === 'completed') {
    a.summary = r.summary?.join('\n');
    a.nextSteps = r.nextSteps || [];
    if (a.nextSteps.length) a.followUp = a.nextSteps.join('\n');
  } else if (type === 'call.transcript.completed' && r.processingStatus === 'completed') {
    a.transcript = r.dialogue?.map(d => (d.identifier || d.userId || 'Speaker') + ': ' + d.content).join('\n');
  }
  return a;
}

function handler(db, office) {
  return async (req, res) => {
    let c;
    try { c = await office.read(); } catch { return res.sendStatus(503); }
    if (!db || !c) return res.status(503).json({ error: 'Quo setup is incomplete.' });
    if (!signed(req.headers, req.body, c.key)) return res.sendStatus(401);
    let event, item;
    try {
      event = JSON.parse(req.body.toString('utf8'));
      if (event.apiVersion !== VERSION || !event.data?.context) return res.sendStatus(422);
      const context = event.data.context;
      if (context.orgId !== c.orgId || context.phoneNumberId !== c.phoneNumberId) return res.sendStatus(204);
      if (!EVENTS.includes(event.type)) return res.sendStatus(204);
      item = activity(event);
    } catch { return res.sendStatus(422); }
    try {
      const { error } = await db.rpc('record_quo_activity', { p_org: CRM_ORG, p_event: item });
      if (error) throw error;
      return res.sendStatus(204);
    } catch (err) {
      console.error('Quo activity could not be saved', { eventId: event.id, code: err.code || 'unavailable' });
      return res.sendStatus(503);
    }
  };
}

module.exports = { VERSION, CRM_ORG, EVENTS, connection, handler, signed, activity };
