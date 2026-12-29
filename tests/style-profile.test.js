const assert = require('node:assert/strict');
const express = require('express');
const { createStyleRouter, styleContext } = require('../routes/style-profile');
const rows = new Map();
const db = { from(table) {
  assert.equal(table, 'nood_style_profiles');
  let insert, update;
  const where = {};
  return {
    select() { return this; },
    eq(key, value) { where[key] = value; return this; },
    insert(row) { insert = row; return this; },
    update(row) { update = row; return this; },
    async maybeSingle() {
      const id = insert?.customer_id || where.customer_id;
      const existing = rows.get(id);
      if (insert && existing) return { error: { code: '23505' } };
      if (update && existing?.revision !== where.revision) return { data: null };
      if (insert || update) rows.set(id, insert || update);
      return { data: rows.get(id) || null };
    },
  };
} };
const app = express();
app.use(express.json(), createStyleRouter({ db, authenticate: async req =>
  req.headers.authorization ? { userId: req.headers.authorization } : null }));
const server = app.listen(0, '127.0.0.1', async () => {
  const url = 'http://127.0.0.1:' + server.address().port + '/api/account/style';
  async function call(user, body, status = 200) {
    const res = await fetch(url, { headers: { authorization: user, 'Content-Type': 'application/json' },
      method: body ? 'PUT' : 'GET', body: JSON.stringify(body) });
    assert.equal(res.status, status);
    assert.match(res.headers.get('cache-control'), /no-store/);
    if (res.ok) return res.json();
  }
  try {
    const choices = { colors: ['black'], silhouettes: ['regular'], vibes: ['sporty'], brands: ['local'],
      categories: ['tops'], occasions: ['gym'] };
    const edit = { owner: 'A', revision: 0, choices, khiel_enabled: true };
    await call('', undefined, 401);
    await call('B', edit, 403);
    await call('A', { ...edit, choices: { ...choices, colors: ['invalid'] } }, 400);
    await call('A', edit);
    assert.equal((await call('B')).profile, null);
    assert.deepEqual((await call('A')).profile.choices, choices);
    await call('A', edit, 409);
    await call('B', { ...edit, owner: 'B', khiel_enabled: false });
    assert.equal(await styleContext(db, { userId: 'B' }), '');
    assert.match(await styleContext(db, { userId: 'A' }), /sporty/);
    await call('A', { ...edit, revision: 1, choices: null, khiel_enabled: false });
    await call('A', { ...edit, revision: 1 }, 409);
    assert.equal(await styleContext(db, { userId: 'A' }), '');
    assert.equal((await call('A')).profile.choices, null);
    assert.deepEqual((await call('B')).profile.choices, choices);
    console.log('Style API passed isolation, opt-in, validation, reset and concurrent edits');
  } finally { server.close(); }
});
