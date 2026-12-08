const { VERSION, EVENTS, connection } = require('./quo');

// Verified in Pool Authority's Quo workspace. Enrollment is restricted to
// this line until the office deliberately switches after the carrier port.
const NUMBER = '+15165308691';
const ENDPOINT = 'https://pool-authority-server.onrender.com/api/webhooks/quo';
const LABEL = 'Pool Authority CRM office communications';

function problem(publicMessage) {
  return Object.assign(new Error(publicMessage), { publicMessage });
}

function createOffice(db, fetcher = fetch) {
  let cached = null, expires = 0, pending = null;

  async function read() {
    if (Date.now() < expires) return cached;
    const { data, error } = await db.rpc('quo_office_connection');
    if (error) throw error;
    cached = connection(data);
    if (data && !cached) throw problem('The saved Quo connection needs review.');
    expires = Date.now() + (cached ? 60000 : 5000);
    return cached;
  }

  async function save(config) {
    const { error } = await db.rpc('quo_save_office_connection', { p_config: config });
    if (error) throw error;
    cached = config;
    expires = Date.now() + 60000;
  }

  async function status() {
    const c = await read();
    return { configured: Boolean(c?.enabled), number: NUMBER };
  }

  async function enroll(key) {
    async function request(path, method = 'GET', body) {
      const res = await fetcher('https://api.quo.com' + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: key, 'Quo-Api-Version': VERSION, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
      if (!res.ok) throw problem(res.status === 401 || res.status === 403
        ? 'Quo declined this key. Check that it belongs to this workspace and can manage webhooks.'
        : 'Quo could not complete setup (HTTP ' + res.status + '). Retry from Communications.');
      return (await res.json()).data;
    }
    const numbers = await request('/phone-numbers?phoneNumber=' + encodeURIComponent(NUMBER));
    const line = numbers.find(n => n.phoneNumber === NUMBER);
    if (!line || !/^PN[\w-]+$/.test(line.id)) throw problem('The Primary office number (516) 530-8691 was not found in this Quo workspace.');
    let c = await read();
    if (c && c.phoneNumberId !== line.id) throw problem('The saved line differs from the selected workspace. Review its setup before switching.');
    const all = await request('/webhooks');
    const matching = all.filter(h => h.url === ENDPOINT && h.resourceIds?.includes(line.id));
    if (!c) {
      if (matching.length) throw problem('A webhook for this line already points to the CRM. Review its signing configuration before adding another.');
      const hook = await request('/webhooks', 'POST', { url: ENDPOINT, status: 'disabled', label: LABEL, events: EVENTS, resourceIds: [line.id] });
      c = connection({ orgId: hook.orgId, phoneNumberId: line.id, number: NUMBER, hookId: hook.id, key: hook.key, enabled: false });
      if (!c || !/^\d+$/.test(c.hookId)) throw problem('Quo did not return the signing details needed for this line.');
      await save(c);
    } else if (!matching.some(h => h.id === c.hookId && h.orgId === c.orgId)) {
      throw problem('The saved Quo webhook is missing or belongs to another workspace. Review the connection before proceeding.');
    }
    const active = await request('/webhooks/' + c.hookId, 'PATCH', { status: 'enabled', events: EVENTS, resourceIds: [line.id] });
    if (active.status !== 'enabled' || active.id !== c.hookId) throw problem('Quo has not confirmed that delivery is enabled. Retry setup.');
    await save({ ...c, enabled: true });
    return status();
  }

  return { read, status, connect(key) {
    if (pending) throw problem('Office line setup is already running.');
    pending = enroll(key).finally(() => { pending = null; });
    return pending;
  } };
}

module.exports = { createOffice, NUMBER, ENDPOINT };
