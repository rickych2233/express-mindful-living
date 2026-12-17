const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { pool } = require("../src/config/database");
const { signAccessToken } = require("../src/middleware/auth");
const { router: progressRoutes } = require("../src/routes/progressRoutes");

let server;
let baseUrl;
let originalQuery;

// In-memory serialized store mirroring PostgreSQL user_progress PK (user_id, chapter_id, section_id)
const chaptersSet = new Set([1, 3, 7]);
const store = new Map();
let clockTick = 1700000000000;
let queryQueue = Promise.resolve();

function nextIso() {
  clockTick += 1000;
  return new Date(clockTick).toISOString();
}

function installMockDb() {
  pool.query = (sql, params = []) => {
    const run = async () => {
      if (sql.includes("FROM chapters c") && sql.includes("INSERT INTO user_progress")) {
        const [userId, chapterId] = params;
        if (!chaptersSet.has(chapterId)) {
          return { rows: [] };
        }
        const key = `${userId}:${chapterId}:`;
        const now = nextIso();
        const existing = store.get(key);
        if (existing) {
          const updated = { ...existing, updated_at: now };
          store.set(key, updated);
          return { rows: [{ ...updated }] };
        }
        const created = {
          user_id: userId,
          chapter_id: chapterId,
          section_id: "",
          completed: false,
          watched_seconds: 0,
          updated_at: now,
        };
        store.set(key, created);
        return { rows: [{ ...created }] };
      }

      if (sql.includes("INSERT INTO user_progress") && sql.includes("GREATEST")) {
        const [userId, chapterId, sectionId, completed, watchedSeconds] = params;
        const key = `${userId}:${chapterId}:${sectionId}`;
        const now = nextIso();
        const existing = store.get(key);
        if (existing) {
          const updated = {
            ...existing,
            completed: Boolean(completed),
            watched_seconds: Math.max(existing.watched_seconds, watchedSeconds),
            updated_at: now,
          };
          store.set(key, updated);
          return { rows: [{ ...updated }] };
        }
        const created = {
          user_id: userId,
          chapter_id: chapterId,
          section_id: sectionId,
          completed: Boolean(completed),
          watched_seconds: watchedSeconds,
          updated_at: now,
        };
        store.set(key, created);
        return { rows: [{ ...created }] };
      }

      if (sql.includes("SELECT chapter_id, section_id, completed, watched_seconds, updated_at")) {
        const [userId] = params;
        const rows = [...store.values()]
          .filter((r) => r.user_id === userId)
          .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
          .map(({ chapter_id, section_id, completed, watched_seconds, updated_at }) => ({
            chapter_id,
            section_id,
            completed,
            watched_seconds,
            updated_at,
          }));
        return { rows };
      }

      throw new Error("Unexpected SQL: " + sql);
    };
    queryQueue = queryQueue.then(run, run);
    return queryQueue;
  };
}

async function reqJson(method, path, token, body) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, body: data };
}

before(async () => {
  originalQuery = pool.query;
  installMockDb();
  const app = express();
  app.use(express.json());
  app.use("/api/progress", progressRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  pool.query = originalQuery;
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("POST /api/progress/opened requires auth and validates chapter_id & chapter existence", async () => {
  const token = signAccessToken({ id: 42, email: "u42@example.com", name: "U42" });

  const unauth = await reqJson("POST", "/api/progress/opened", null, { chapter_id: 3 });
  assert.equal(unauth.status, 401);

  for (const bad of [{}, { chapter_id: null }, { chapter_id: 0 }, { chapter_id: -2 }, { chapter_id: 1.5 }, { chapter_id: "abc" }, { chapter_id: true }, { chapter_id: 999999999999 }]) {
    const res = await reqJson("POST", "/api/progress/opened", token, bad);
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(bad)}`);
  }

  const missingChapter = await reqJson("POST", "/api/progress/opened", token, { chapter_id: 999 });
  assert.equal(missingChapter.status, 404);
});

test("POST /api/progress/opened creates chapter-level row, enforces token ownership, and GET returns it", async () => {
  store.clear();
  const tokenUser1 = signAccessToken({ id: 10, email: "u10@example.com", name: "U10" });
  const tokenUser2 = signAccessToken({ id: 20, email: "u20@example.com", name: "U20" });

  // Spoofed user_id in body must be ignored; req.user.id wins
  const opened = await reqJson("POST", "/api/progress/opened", tokenUser1, {
    chapter_id: 3,
    user_id: 20,
    completed: true,
    watched_seconds: 999,
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.user_id, 10);
  assert.equal(opened.body.chapter_id, 3);
  assert.equal(opened.body.section_id, "");
  assert.equal(opened.body.completed, false);
  assert.equal(opened.body.watched_seconds, 0);
  assert.equal(typeof opened.body.updated_at, "string");

  const user2List = await reqJson("GET", "/api/progress", tokenUser2);
  assert.equal(user2List.status, 200);
  assert.deepEqual(user2List.body, []);

  const user1List = await reqJson("GET", "/api/progress", tokenUser1);
  assert.equal(user1List.status, 200);
  assert.equal(user1List.body.length, 1);
  assert.equal(user1List.body[0].chapter_id, 3);
  assert.equal(user1List.body[0].section_id, "");
});

test("POST /api/progress/opened preserves completed and watched_seconds on conflict and simultaneous writes", async () => {
  store.clear();
  const token = signAccessToken({ id: 15, email: "u15@example.com", name: "U15" });

  // Concurrent PUT (completed=true, watched_seconds=185) + multiple POST /opened calls
  const [putRes, open1, open2, open3] = await Promise.all([
    reqJson("PUT", "/api/progress", token, {
      chapter_id: 7,
      section_id: "",
      completed: true,
      watched_seconds: 185,
    }),
    reqJson("POST", "/api/progress/opened", token, { chapter_id: 7 }),
    reqJson("POST", "/api/progress/opened", token, { chapter_id: 7 }),
    reqJson("POST", "/api/progress/opened", token, { chapter_id: 7 }),
  ]);

  assert.equal(putRes.status, 200);
  assert.equal(open1.status, 200);
  assert.equal(open2.status, 200);
  assert.equal(open3.status, 200);

  // Subsequent POST /opened after completion must ONLY bump updated_at and keep completed=true, watched_seconds=185
  const beforeReopen = open3.body.updated_at;
  const reopened = await reqJson("POST", "/api/progress/opened", token, { chapter_id: 7 });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.completed, true);
  assert.equal(reopened.body.watched_seconds, 185);
  assert.equal(reopened.body.section_id, "");
  assert.ok(reopened.body.updated_at > beforeReopen);

  // Open chapter 1 earlier vs reopen chapter 7 -> GET /api/progress orders newest updated_at first
  await reqJson("POST", "/api/progress/opened", token, { chapter_id: 1 });
  await reqJson("POST", "/api/progress/opened", token, { chapter_id: 7 });
  const list = await reqJson("GET", "/api/progress", token);
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.map((r) => ({ chapter_id: r.chapter_id, completed: r.completed, watched_seconds: r.watched_seconds })),
    [
      { chapter_id: 7, completed: true, watched_seconds: 185 },
      { chapter_id: 1, completed: false, watched_seconds: 0 },
    ],
  );
});
