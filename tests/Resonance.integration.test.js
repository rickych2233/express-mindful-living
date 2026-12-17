const test = require('node:test');
const assert = require('node:assert/strict');
const enabled = process.env.RUN_DB_TESTS === '1';

// Real-PostgreSQL proof of the resonance SQL: the boot DDL, the transactional
// toggle, the GREATEST floor, ON CONFLICT semantics, and EXISTS visibility.
// Opt-in like Section.integration.test.js: RUN_DB_TESTS=1 with a DB_NAME
// ending in _test, everything inside a disposable schema.
test('real PostgreSQL: per-user resonance toggle and is_resonated visibility', { skip: !enabled }, async t => {
  assert.match(process.env.DB_NAME || '', /_test$/, 'Use a dedicated test database');
  const { pool } = require('../src/config/database');
  const express = require('express');
  const { signAccessToken } = require('../src/middleware/auth');
  const { DISCUSSION_RESONANCES_DDL } = require('../src/config/initDatabase');
  const communityRoutes = require('../src/routes/communityRoutes');

  const schema = `resonance_check_${process.pid}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.end();
  const { Pool } = require('pg');
  const isolated = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  });
  // Models and routes hold the shared pool object; route them to the isolated one.
  pool.query = isolated.query.bind(isolated);
  pool.connect = isolated.connect.bind(isolated);

  let server;
  const tokenOf = (id, email) => signAccessToken({ id, email, name: email });
  const req = async (method, path, token) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const counter = async (id) => {
    const { rows } = await pool.query('SELECT resonated FROM discussions WHERE id = $1', [id]);
    return Number(rows[0].resonated);
  };
  const likeRows = async (id) =>
    (await pool.query('SELECT count(*)::int AS n FROM discussion_resonances WHERE discussion_id = $1', [id])).rows[0].n;

  try {
    await pool.query(`
      CREATE TABLE users (id SERIAL PRIMARY KEY, name VARCHAR(100), email VARCHAR(255) UNIQUE, password_hash VARCHAR(255), avatar_url TEXT);
      CREATE TABLE discussions (id SERIAL PRIMARY KEY, name VARCHAR(255), avatar VARCHAR(255), message TEXT NOT NULL, category VARCHAR(100), resonated VARCHAR(50), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL);
      CREATE TABLE discussion_replies (id SERIAL PRIMARY KEY, discussion_id INTEGER REFERENCES discussions(id) ON DELETE CASCADE);
      ${DISCUSSION_RESONANCES_DDL};
      INSERT INTO users (id, name, email, password_hash) VALUES
        (1, 'Ada', 'ada@example.invalid', 'x'), (2, 'Bayu', 'bayu@example.invalid', 'x'), (3, 'Citra', 'citra@example.invalid', 'x');
      INSERT INTO discussions (id, name, message, resonated, user_id) VALUES
        (1, 'Ada', 'base 45', '45', 1),
        (2, 'Ada', 'base 0', '0', 1),
        (3, 'Ada', 'garbage abc', 'abc', 1),
        (4, 'Ada', 'null base', NULL, 1);
      SELECT setval('discussions_id_seq', 4);
    `);

    const app = express();
    app.use(express.json());
    app.use('/api/community', communityRoutes);
    server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));

    const u1 = tokenOf(1, 'ada@example.invalid');
    const u2 = tokenOf(2, 'bayu@example.invalid');

    await t.test('401 without token, 404 for a missing discussion', async () => {
      assert.equal((await req('POST', '/api/community/discussions/1/resonate', null)).status, 401);
      assert.equal((await req('POST', '/api/community/discussions/999/resonate', u1)).status, 404);
    });

    await t.test('like increments once per user and is_resonated follows only that user', async () => {
      const like = await req('POST', '/api/community/discussions/1/resonate', u1);
      assert.deepEqual(like.body, { resonated: 46, is_resonated: true });

      const feed = (tok) => req('GET', '/api/community/discussions', tok).then(r => r.body.find(d => d.id === 1));
      assert.equal((await feed(null)).is_resonated, false);
      assert.equal((await feed(u2)).is_resonated, false);
      assert.equal((await feed(u1)).is_resonated, true);
    });

    await t.test('second resonate by the same user toggles off and decrements', async () => {
      const off = await req('POST', '/api/community/discussions/1/resonate', u1);
      assert.deepEqual(off.body, { resonated: 45, is_resonated: false });
      assert.equal(await likeRows(1), 0);
    });

    await t.test('two different users each add one', async () => {
      assert.deepEqual((await req('POST', '/api/community/discussions/2/resonate', u1)).body, { resonated: 1, is_resonated: true });
      assert.deepEqual((await req('POST', '/api/community/discussions/2/resonate', u2)).body, { resonated: 2, is_resonated: true });
      assert.equal(await likeRows(2), 2);
    });

    await t.test('concurrent same-user double-tap nets to one toggle (FOR UPDATE serialization)', async () => {
      const [a, b] = await Promise.all([
        req('POST', '/api/community/discussions/2/resonate', u1),
        req('POST', '/api/community/discussions/2/resonate', u1),
      ]);
      // u1 enters liked, so the serialized pair is exactly one delete + one
      // insert: one response says false, the other true, and the state that
      // u1 liked survives. No double increment.
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal([a.body.is_resonated, b.body.is_resonated].filter(Boolean).length, 1);
      assert.equal(await counter(2), 2);
      assert.equal(await likeRows(2), 2);
    });

    await t.test('concurrent likes from different users all count', async () => {
      const u3 = tokenOf(3, 'citra@example.invalid');
      const results = await Promise.all([
        req('POST', '/api/community/discussions/4/resonate', u3),
        req('POST', '/api/community/discussions/4/resonate', u2),
      ]);
      assert.ok(results.every(r => r.status === 200 && r.body.is_resonated === true));
      assert.equal(await likeRows(4), 2);
      assert.equal(await counter(4), 2); // NULL base reads as 0, then +1 +1
    });

    await t.test('garbage and NULL counter values read as 0; decrement floors at 0', async () => {
      // Garbage text 'abc' reads as 0.
      assert.deepEqual((await req('POST', '/api/community/discussions/3/resonate', u1)).body, { resonated: 1, is_resonated: true });
      assert.deepEqual((await req('POST', '/api/community/discussions/3/resonate', u1)).body, { resonated: 0, is_resonated: false });

      // NULL base reads as 0 (u1 has no row on d4).
      await pool.query('UPDATE discussions SET resonated = NULL WHERE id = 4');
      assert.deepEqual((await req('POST', '/api/community/discussions/4/resonate', u1)).body, { resonated: 1, is_resonated: true });

      // Drifted counter below its like rows: unlike must stop at 0, not go negative
      // (u2 still holds a like row from the concurrency test).
      await pool.query("UPDATE discussions SET resonated = '0' WHERE id = 4");
      assert.deepEqual((await req('POST', '/api/community/discussions/4/resonate', u2)).body, { resonated: 0, is_resonated: false });
    });
  } finally {
    if (server) await new Promise(r => server.close(r));
    await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await isolated.end().catch(() => {});
  }
});
