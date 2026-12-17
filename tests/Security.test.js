const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { pool } = require("../src/config/database");
const { signAccessToken } = require("../src/middleware/auth");

const authRoutes = require("../src/routes/authRoutes");
const userRoutes = require("../src/routes/userRoutes");
const chapterRoutes = require("../src/routes/chapterRoutes");
const communityRoutes = require("../src/routes/communityRoutes");
const notesRoutes = require("../src/routes/notesRoutes");
const translationRoutes = require("../src/routes/translationRoutes");
const mediaRoutes = require("../src/routes/mediaRoutes");

let server;
let baseUrl;
let originalQuery;
let originalConnect;

const users = new Map([
  [1, { id: 1, name: "User", email: "user@example.com", role: "user", active: true, email_verified: true, donation_amount: "0.00", password_hash: "$2b$10$hash" }],
  [2, { id: 2, name: "Paid", email: "paid@example.com", role: "user", active: true, email_verified: true, donation_amount: "50000.00", password_hash: "$2b$10$hash" }],
  [3, { id: 3, name: "Admin", email: "admin@example.com", role: "admin", active: true, email_verified: true, donation_amount: "0.00", password_hash: "$2b$10$hash" }],
  [4, { id: 4, name: "Suspended", email: "suspended@example.com", role: "user", active: false, email_verified: true, donation_amount: "0.00", password_hash: "$2b$10$hash" }],
]);
let refreshRevocations = 0;
let mediaLastFilter = null;

function installMockDb() {
  const runQuery = (sql, params = []) => {
    if (sql.includes("SELECT * FROM users WHERE id = $1")) {
      const row = users.get(Number(params[0]));
      return { rows: row ? [row] : [] };
    }
    if (sql.includes("SELECT id, name, email, donation_amount, active, biometric_enabled, avatar_url, role, created_at") && sql.includes("FROM users")) {
      const row = users.get(Number(params[0]));
      return { rows: row ? [row] : [] };
    }
    if (sql.includes("SELECT * FROM users") && sql.includes("lower(email) = lower($1)")) {
      const email = String(params[0]).trim().toLowerCase();
      const row = [...users.values()].find((u) => u.email.toLowerCase() === email);
      return { rows: row ? [row] : [] };
    }
    if (sql.includes("UPDATE refresh_tokens SET revoked_at = NOW()")) {
      refreshRevocations++;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT value FROM app_settings WHERE key = $1")) {
      return { rows: [{ value: 4 }] };
    }
    if (sql.includes("SELECT COUNT(*)::int AS position") && sql.includes("FROM chapters")) {
      const order = Number(params[0]);
      const id = Number(params[1]);
      // Mock published chapters: id=1 (order 1), id=101 (order 2), id=102 (order 3), id=103 (order 4), id=2 (order 5)
      const published = [
        { id: 1, chapter_order: 1 },
        { id: 101, chapter_order: 2 },
        { id: 102, chapter_order: 3 },
        { id: 103, chapter_order: 4 },
        { id: 2, chapter_order: 5 },
      ];
      const position = published.filter(
        (c) => c.chapter_order < order || (c.chapter_order === order && c.id <= id)
      ).length;
      return { rows: [{ position }] };
    }
    if (sql.includes("FROM chapters c") && !sql.includes("WHERE c.id = $1")) {
      return {
        rows: [
          { id: 1, chapter_order: 1, status: "Published", title: { en: "Ch1" }, sections: [{ id: 10, status: "Published" }, { id: 11, status: "Drafted" }] },
          { id: 2, chapter_order: 5, status: "Published", title: { en: "Ch5" }, sections: [{ id: 20, status: "Published" }] },
          { id: 3, chapter_order: 6, status: "Drafted", title: { en: "Draft" }, sections: [] },
        ],
      };
    }
    if (sql.includes("FROM chapters c") && sql.includes("WHERE c.id = $1")) {
      const id = Number(params[0]);
      if (id === 1) return { rows: [{ id: 1, chapter_order: 1, status: "Published", title: { en: "Ch1" } }] };
      if (id === 2) return { rows: [{ id: 2, chapter_order: 5, status: "Published", title: { en: "Ch5" } }] };
      if (id === 3) return { rows: [{ id: 3, chapter_order: 6, status: "Drafted", title: { en: "Draft" } }] };
      return { rows: [] };
    }
    if (sql.includes("FROM sections s") && sql.includes("WHERE s.chapter_id = $1")) {
      const cid = Number(params[0]);
      if (cid === 1) {
        return {
          rows: [
            { id: 10, chapter_id: 1, status: "Published", title: { en: "Pub" }, contents: [] },
            { id: 11, chapter_id: 1, status: "Drafted", title: { en: "Drf" }, contents: [] },
          ],
        };
      }
      return { rows: [{ id: 20, chapter_id: 2, status: "Published", title: { en: "Paid" }, contents: [] }] };
    }
    if (sql.includes("SELECT * FROM media_files")) {
      mediaLastFilter = { sql, params };
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO discussions")) {
      return { rows: [{ id: 99, message: params[2], resonated: params[6], user_id: params[7] }] };
    }
    throw new Error("Unexpected SQL in Security.test.js: " + sql);
  };
  const query = (sql, params) => Promise.resolve(runQuery(sql, params));
  pool.query = query;
  pool.connect = async () => ({ query, release: () => {} });
}

async function req(method, urlPath, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, body: data };
}

before(async () => {
  originalQuery = pool.query;
  originalConnect = pool.connect;
  installMockDb();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use("/api/users", userRoutes);
  app.use("/api/chapters", chapterRoutes);
  app.use("/api/community", communityRoutes);
  app.use("/api", notesRoutes);
  app.use("/api/translate", translationRoutes);
  app.use("/api/media", mediaRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  await new Promise((resolve) => server.close(resolve));
});

test("blocks unauthenticated and non-admin access to admin/moderation/translate endpoints", async () => {
  const userTok = signAccessToken(users.get(1));
  assert.equal((await req("GET", "/api/community/reported")).status, 401);
  assert.equal((await req("GET", "/api/community/reported", { token: userTok })).status, 403);
  assert.equal((await req("PUT", "/api/community/reported/1", { token: userTok, body: { ignored: true } })).status, 403);
  assert.equal((await req("POST", "/api/community/categories", { token: userTok, body: { name: "x", color: "#000" } })).status, 403);
  assert.equal((await req("DELETE", "/api/community/categories/1")).status, 401);
  assert.equal((await req("POST", "/api/note-categories", { token: userTok, body: { name: "x", color: "#000" } })).status, 403);
  assert.equal((await req("POST", "/api/translate", { body: { text: "hello" } })).status, 401);
  assert.equal((await req("POST", "/api/translate", { token: userTok, body: { text: "hello" } })).status, 403);
  assert.equal((await req("GET", "/api/auth/otp/status")).status, 401);
  assert.equal((await req("GET", "/api/auth/otp/status", { token: userTok })).status, 403);
});

test("enforces Published filtering and paywall entitlement on chapters, sections, and media", async () => {
  const freeTok = signAccessToken(users.get(1));
  const paidTok = signAccessToken(users.get(2));
  const adminTok = signAccessToken(users.get(3));

  const anonCh = await req("GET", "/api/chapters");
  assert.equal(anonCh.status, 200);
  assert.deepEqual(anonCh.body.chapters.map((c) => c.id), [1, 2]);
  assert.deepEqual(anonCh.body.chapters[0].sections.map((s) => s.id), [10]);

  assert.equal((await req("GET", "/api/chapters/3")).status, 404);
  assert.equal((await req("GET", "/api/chapters/3", { token: adminTok })).status, 200);

  const freeSec = await req("GET", "/api/chapters/1/sections", { token: freeTok });
  assert.equal(freeSec.status, 200);
  assert.deepEqual(freeSec.body.sections.map((s) => s.id), [10]);

  assert.equal((await req("GET", "/api/chapters/2/sections")).status, 401);
  assert.equal((await req("GET", "/api/chapters/2/sections", { token: freeTok })).status, 403);
  assert.equal((await req("GET", "/api/chapters/2/sections", { token: paidTok })).status, 200);
  assert.equal((await req("GET", "/api/chapters/2/sections", { token: adminTok })).status, 200);

  await req("GET", "/api/media?status=Drafted", { token: freeTok });
  assert.equal(mediaLastFilter.params.includes("Published"), true);
  assert.equal(mediaLastFilter.params.includes("Drafted"), false);
});

test("prevents suspended account overwrite, reactivation, and resonated spoofing", async () => {
  const freeTok = signAccessToken(users.get(1));
  const dup = await req("POST", "/api/users", {
    body: { name: "Hacker", email: "suspended@example.com", password: "NewPassword123!" },
  });
  assert.equal(dup.status, 409);

  const verifySuspended = await req("POST", "/api/auth/otp/verify", {
    body: { email: "suspended@example.com", code: "123456", purpose: "activation" },
  });
  assert.equal(verifySuspended.status, 401);

  const resetSuspended = await req("POST", "/api/auth/reset-password", {
    body: { email: "suspended@example.com", code: "123456", newPassword: "NewPassword123!" },
  });
  assert.equal(resetSuspended.status, 401);

  const disc = await req("POST", "/api/community/discussions", {
    token: freeTok,
    body: { message: "hi", resonated: 9999 },
  });
  assert.equal(disc.status, 201);
  assert.equal(disc.body.resonated, 0);
});

test("rejects spoofed HTML avatar upload and leaves no file on disk", async () => {
  const freeTok = signAccessToken(users.get(1));
  const uploadDir = path.join(__dirname, "../uploads");
  const beforeFiles = new Set(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : []);

  const form = new FormData();
  form.append("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "evil.html");
  const res = await fetch(`${baseUrl}/api/auth/profile/avatar`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${freeTok}` },
    body: form,
  });
  assert.equal(res.status, 400);

  const formFakePng = new FormData();
  formFakePng.append("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "evil.png");
  const res2 = await fetch(`${baseUrl}/api/auth/profile/avatar`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${freeTok}` },
    body: formFakePng,
  });
  assert.equal(res2.status, 400);

  const afterFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
  assert.deepEqual(afterFiles.filter((f) => !beforeFiles.has(f)), []);
});

test("rate-limits repeated failed logins with retryAfterSeconds and keeps /refresh independent", async () => {
  let lastRes;
  for (let i = 0; i < 6; i++) {
    lastRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "wrong-password" }),
    });
  }
  assert.equal(lastRes.status, 429);
  assert.ok(Number(lastRes.headers.get("retry-after")) > 0);
  const body = await lastRes.json();
  assert.equal(typeof body.retryAfterSeconds, "number");
  assert.ok(body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 60);
  assert.match(body.message, /detik/i);

  // /refresh uses its own limiter and is not blocked by /login lockout
  const refreshRes = await req("POST", "/api/auth/refresh", { body: {} });
  assert.equal(refreshRes.status, 400);

  // adrianhalim@email.com is exempt from login rate-limiting
  for (let i = 0; i < 8; i++) {
    const adrianRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "adrianhalim@email.com", password: "wrong-password" }),
    });
    assert.equal(adrianRes.status, 401);
  }
});
