const express = require('express');
const { randomUUID } = require('node:crypto');
const { RtcRole, RtcTokenBuilder } = require('agora-token');
const { authenticateCustomer } = require('../services/customer-auth');

// One replica, one support operator. Leases expire if either app disappears.
const lease = 25000;
const maxWait = 300000;
const maxTalk = 600000;
const gid = /^gid:\/\/shopify\/Customer\/\d+$/;

function createVoiceRouter({ env = process.env, authenticate = authenticateCustomer, now = Date.now } = {}) {
  const router = express.Router();
  const { AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: certificate,
    NOOD_AGORA_AGENT_ID: operator, NOOD_AGORA_PILOT_ID: pilot } = env;
  const operatorEmail = String(env.NOOD_AGORA_AGENT_EMAIL || '').trim().toLowerCase();
  const testerEmail = String(env.NOOD_AGORA_PILOT_EMAIL || '').trim().toLowerCase();
  const testers = pilot ? pilot.split(',').map(value => value.trim()) : [];
  const validEmail = value => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(value);
  // If both constraints are configured the authenticated account must match both.
  const configured = Boolean(operator || operatorEmail) &&
    (!operator || gid.test(operator)) &&
    (!operatorEmail || validEmail(operatorEmail));
  // An empty or malformed allowlist must never make the pilot public.
  const pilotConfigured = Boolean(testers.length || testerEmail) &&
    testers.every(id => gid.test(id) && id !== operator) &&
    (!testerEmail || (validEmail(testerEmail) && testerEmail !== operatorEmail));
  const ready = env.NOOD_AGORA_ENABLED === 'true' && configured && pilotConfigured &&
    [appId, certificate].every(value => /^[a-f0-9]{32}$/i.test(value));
  let queue = [], desk = null, call = null;
  const attempts = new Map();

  function clean(t) {
    if (desk && t - desk.seen >= lease) desk = null;
    if (!desk || (call && (t - call.seen >= lease || t >= call.until))) call = null;
    queue = desk ? queue.filter(item => t - item.seen < lease && t - item.at < maxWait) : [];
    for (const [key, expires] of attempts) if (expires <= t) attempts.delete(key);
  }

  router.post('/api/support/khiel/voice', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const fail = (code, error) => res.status(code).json({ error });
    if (!ready) return fail(503, 'disabled');
    let user;
    try { user = await authenticate(req); } catch { return fail(503, 'offline'); }
    if (!user?.userId || user.developmentTestSession) return fail(401, 'signin');
    const id = user.userId;
    if (!gid.test(id)) return fail(401, 'signin');
    // Identity comes exclusively from the server's Shopify Customer Account lookup.
    const email = String(user.email || '').trim().toLowerCase();
    const agent = (!operator || id === operator) && (!operatorEmail || email === operatorEmail);
    const allowed = (!testers.length || testers.includes(id)) && (!testerEmail || email === testerEmail);
    if (!agent && !allowed) return fail(403, 'disabled');
    const { action, session, first } = req.body || {};
    if (!['status','online','join','answer','leave','offline'].includes(action) ||
        typeof session !== 'string' || !/^[A-Za-z0-9-]{16,80}$/.test(session)) return fail(400, 'invalid');
    const t = now();
    clean(t);
    const mine = entry => entry?.id === id && entry.session === session;
    if (action === 'leave' || action === 'offline') {
      if (agent && mine(desk)) {
        call = null;
        if (action === 'offline') { desk = null; queue = []; }
      } else if (mine(call)) call = null;
      queue = queue.filter(entry => !mine(entry));
    } else if (agent) {
      if (action === 'join') return fail(403, 'role');
      if (action === 'online') {
        if (desk && !mine(desk)) return fail(409, 'other_device');
        desk = { id, session, seen: t };
      }
      if (mine(desk)) desk.seen = t;
      if (action === 'answer') {
        if (!mine(desk)) return fail(403, 'offline');
        if (call || !queue.length || queue[0].key !== first) return fail(409, 'changed');
        const channel = 'khiel-' + randomUUID();
        const tokens = [1, 2].map(uid => RtcTokenBuilder.buildTokenWithUid(
          appId, certificate, channel, uid, RtcRole.PUBLISHER, maxTalk / 1000, maxTalk / 1000));
        if (!tokens.every(Boolean)) return fail(503, 'configuration');
        call = { ...queue.shift(), channel, tokens, until: t + maxTalk };
      }
    } else {
      if (action === 'online' || action === 'answer') return fail(403, 'role');
      if (action === 'join' && !mine(call) && !queue.some(mine)) {
        if (!desk) return fail(409, 'offline');
        if (call?.id === id || queue.some(item => item.id === id)) return fail(409, 'other_device');
        if (queue.length >= 10 || attempts.has(id)) return fail(429, 'busy');
        attempts.set(id, t + 20000);
        queue.push({ id, session, key: randomUUID(), at: t, seen: t });
      }
      const entry = queue.find(mine);
      if (entry) entry.seen = t;
      if (mine(call)) call.seen = t;
    }
    const info = { agent, online: agent ? mine(desk) : Boolean(desk) };
    if (call && (mine(call) || (agent && mine(desk)))) {
      const uid = agent ? 2 : 1;
      return res.json({ ...info, state: 'call', appId, channel: call.channel, uid,
        token: call.tokens[uid - 1], remaining: call.until - t });
    }
    if (agent && mine(desk)) {
      return res.json({ ...info, state: 'desk', waiting: queue.length, first: queue[0]?.key });
    }
    const index = queue.findIndex(mine);
    if (index >= 0) return res.json({ ...info, state: 'waiting', position: index + 1 });
    return res.json({ ...info, state: 'idle' });
  });
  return router;
}
module.exports = { createVoiceRouter };
