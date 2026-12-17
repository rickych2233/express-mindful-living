const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { pool } = require("../src/config/database");
const { signAccessToken } = require("../src/middleware/auth");
const communityRoutes = require("../src/routes/communityRoutes");

let server;
let baseUrl;
let originalQuery;
let originalConnect;

// In-memory store mirroring the real tables:
// discussions.id -> { resonated: text }, likes Set keyed `${discussionId}:${userId}`
const discussions = new Map();
const likes = new Set();

function installMockDb() {
  const runQuery = (sql, params = []) => {
    if (/^BEGIN$/i.test(sql) || /^COMMIT$/i.test(sql) || /^ROLLBACK$/i.test(sql)) {
      return { rows: [] };
    }
    if (sql.includes("FROM discussions WHERE id = $1 FOR UPDATE")) {
      const id = Number(params[0]);
      return { rows: discussions.has(id) ? [{ id }] : [] };
    }
    if (sql.includes("INSERT INTO discussion_resonances")) {
      const key = `${Number(params[0])}:${Number(params[1])}`;
      if (likes.has(key)) return { rows: [] };
      likes.add(key);
      return { rows: [{ discussion_id: Number(params[0]) }] };
    }
    if (sql.includes("DELETE FROM discussion_resonances")) {
      likes.delete(`${Number(params[0])}:${Number(params[1])}`);
      return { rows: [] };
    }
    if (sql.includes("UPDATE discussions SET resonated = GREATEST")) {
      const sign = sql.includes("+ 1") ? 1 : -1;
      const row = discussions.get(Number(params[0]));
      const current = /^\d+$/.test(row.resonated ?? "") ? Number(row.resonated) : 0;
      row.resonated = String(Math.max(current + sign, 0));
      return { rows: [{ resonated: row.resonated }] };
    }
    if (sql.includes("SELECT d.*")) {
      const viewerId = params.length > 0 && params[0] != null ? Number(params[0]) : null;
      const rows = [...discussions.values()].map((d) => ({
        ...d,
        reply_count: 0,
        is_resonated: viewerId != null && likes.has(`${d.id}:${viewerId}`),
      }));
      return { rows };
    }
    throw new Error("Unexpected SQL: " + sql);
  };
  const query = (sql, params) => Promise.resolve(runQuery(sql, params));
  pool.query = query;
  pool.connect = async () => ({ query, release: () => {} });
}

async function reqJson(method, path, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method, headers });
  const data = await res.json().catch(() => null);
  return { status: res.status, body: data };
}

before(async () => {
  originalQuery = pool.query;
  originalConnect = pool.connect;
  installMockDb();
  discussions.set(1, { id: 1, resonated: "45" });
  discussions.set(2, { id: 2, resonated: "0" });
  discussions.set(3, { id: 3, resonated: "abc" });
  discussions.set(4, { id: 4, resonated: null });
  discussions.set(5, { id: 5, resonated: "0" });
  const app = express();
  app.use(express.json());
  app.use("/api/community", communityRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("POST resonate requires a token", async () => {
  const res = await reqJson("POST", "/api/community/discussions/1/resonate", null);
  assert.equal(res.status, 401);
});

test("missing discussion returns 404", async () => {
  const token = signAccessToken({ id: 10, email: "u10@example.com", name: "U10" });
  const res = await reqJson("POST", "/api/community/discussions/999/resonate", token);
  assert.equal(res.status, 404);
});

test("like increments, sets is_resonated true for that user only, and anonymous GET stays false", async () => {
  const u1 = signAccessToken({ id: 10, email: "u10@example.com", name: "U10" });
  const u2 = signAccessToken({ id: 20, email: "u20@example.com", name: "U20" });

  const like = await reqJson("POST", "/api/community/discussions/1/resonate", u1);
  assert.equal(like.status, 200);
  assert.deepEqual(like.body, { resonated: 46, is_resonated: true });

  const anon = await reqJson("GET", "/api/community/discussions", null);
  assert.equal(anon.status, 200);
  assert.deepEqual(anon.body.map((d) => [d.id, d.is_resonated]), [
    [1, false],
    [2, false],
    [3, false],
    [4, false],
    [5, false],
  ]);

  const u2View = await reqJson("GET", "/api/community/discussions", u2);
  assert.equal(u2View.body.find((d) => d.id === 1).is_resonated, false);

  const u1View = await reqJson("GET", "/api/community/discussions", u1);
  assert.equal(u1View.body.find((d) => d.id === 1).is_resonated, true);
});

test("second resonate by the same user toggles off and decrements", async () => {
  const u1 = signAccessToken({ id: 10, email: "u10@example.com", name: "U10" });

  const off = await reqJson("POST", "/api/community/discussions/1/resonate", u1);
  assert.deepEqual(off.body, { resonated: 45, is_resonated: false });

  const view = await reqJson("GET", "/api/community/discussions", u1);
  assert.equal(view.body.find((d) => d.id === 1).is_resonated, false);
});

test("two different users each add one", async () => {
  const u1 = signAccessToken({ id: 10, email: "u10@example.com", name: "U10" });
  const u2 = signAccessToken({ id: 20, email: "u20@example.com", name: "U20" });

  const first = await reqJson("POST", "/api/community/discussions/2/resonate", u1);
  assert.deepEqual(first.body, { resonated: 1, is_resonated: true });
  const second = await reqJson("POST", "/api/community/discussions/2/resonate", u2);
  assert.deepEqual(second.body, { resonated: 2, is_resonated: true });

  const u2View = await reqJson("GET", "/api/community/discussions", u2);
  assert.equal(u2View.body.find((d) => d.id === 2).is_resonated, true);
});

test("count never goes below 0 and non-numeric counter values read as 0", async () => {
  const u3 = signAccessToken({ id: 30, email: "u30@example.com", name: "U30" });

  // Real base 0 on a discussion nobody liked (id 5): like, unlike floors at 0,
  // and a further like re-increments from 0 instead of going negative.
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/5/resonate", u3)).body, { resonated: 1, is_resonated: true });
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/5/resonate", u3)).body, { resonated: 0, is_resonated: false });
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/5/resonate", u3)).body, { resonated: 1, is_resonated: true });

  // Garbage text counter 'abc' must not crash or NaN: treated as 0.
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/3/resonate", u3)).body, { resonated: 1, is_resonated: true });
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/3/resonate", u3)).body, { resonated: 0, is_resonated: false });

  // NULL counter behaves the same.
  assert.deepEqual((await reqJson("POST", "/api/community/discussions/4/resonate", u3)).body, { resonated: 1, is_resonated: true });
});

test("an invalid token is treated as anonymous on the public feed (documented choice)", async () => {
  const res = await reqJson("GET", "/api/community/discussions", "not-a-jwt");
  assert.equal(res.status, 200);
  assert.ok(res.body.every((d) => d.is_resonated === false));
});
