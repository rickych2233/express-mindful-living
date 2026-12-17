const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pool } = require("../src/config/database");
const Chapter = require("../src/models/Chapter");
const SectionController = require("../src/controllers/SectionController");
const { AppSetting } = require("../src/models/AppSetting");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test("Chapter.delete compacts remaining chapter_order to 1..N without UNIQUE collisions", async () => {
  const originalConnect = pool.connect;
  const rows = [
    { id: 10, chapter_order: 1, title: { en: "One" } },
    { id: 20, chapter_order: 2, title: { en: "Two" } },
    { id: 30, chapter_order: 3, title: { en: "Three" } },
    { id: 40, chapter_order: 4, title: { en: "Four" } },
  ];

  const assertUniqueOrders = () => {
    const seen = new Set();
    for (const r of rows) {
      assert.equal(seen.has(r.chapter_order), false, `Duplicate chapter_order ${r.chapter_order}`);
      seen.add(r.chapter_order);
    }
  };

  pool.connect = async () => ({
    async query(sql, params = []) {
      const normalized = sql.trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [] };
      }
      if (normalized.startsWith("DELETE FROM chapters WHERE id = $1")) {
        const idx = rows.findIndex((r) => r.id === Number(params[0]));
        if (idx === -1) return { rows: [] };
        const [removed] = rows.splice(idx, 1);
        return { rows: [removed] };
      }
      if (normalized.startsWith("SELECT id FROM chapters ORDER BY chapter_order ASC")) {
        const sorted = [...rows].sort((a, b) => a.chapter_order - b.chapter_order || a.id - b.id);
        return { rows: sorted.map((r) => ({ id: r.id })) };
      }
      if (normalized.startsWith("UPDATE chapters SET chapter_order = $1 WHERE id = $2")) {
        const target = rows.find((r) => r.id === Number(params[1]));
        target.chapter_order = Number(params[0]);
        assertUniqueOrders();
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  });

  try {
    const deleted = await Chapter.delete(20);
    assert.equal(deleted.id, 20);
    const ordered = [...rows].sort((a, b) => a.chapter_order - b.chapter_order);
    assert.deepEqual(
      ordered.map((r) => ({ id: r.id, chapter_order: r.chapter_order })),
      [
        { id: 10, chapter_order: 1 },
        { id: 30, chapter_order: 2 },
        { id: 40, chapter_order: 3 },
      ]
    );
  } finally {
    pool.connect = originalConnect;
  }
});

test("SectionController gates paywall by Published position, not raw chapter_order", async () => {
  const originalQuery = pool.query;
  const originalGetSetting = AppSetting.get;

  // Sparse chapter_order (3, 4, 5) after earlier deletions — only 3 published chapters exist
  const chapters = [
    { id: 3, chapter_order: 3, status: "Published", title: { en: "Ch 3" } },
    { id: 4, chapter_order: 4, status: "Published", title: { en: "Ch 4" } },
    { id: 5, chapter_order: 5, status: "Published", title: { en: "test mutter" } },
  ];

  AppSetting.get = async (key) => (key === "free_chapter_limit" ? 4 : null);
  pool.query = async (sql, params = []) => {
    if (sql.includes("FROM chapters c") && sql.includes("WHERE c.id = $1")) {
      const ch = chapters.find((c) => c.id === Number(params[0]));
      return { rows: ch ? [ch] : [] };
    }
    if (sql.includes("SELECT COUNT(*)::int AS position") && sql.includes("FROM chapters")) {
      const [order, id] = params.map(Number);
      const position = chapters.filter(
        (c) => c.status === "Published" && (c.chapter_order < order || (c.chapter_order === order && c.id <= id))
      ).length;
      return { rows: [{ position }] };
    }
    if (sql.includes("FROM sections s") && sql.includes("WHERE s.chapter_id = $1")) {
      return {
        rows: [{ id: 501, chapter_id: Number(params[0]), status: "Published", title: { en: "Intro" }, contents: [] }],
      };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  };

  try {
    // Chapter with chapter_order=5 is the 3rd published chapter (<= 4) -> free user gets 200
    const res = mockRes();
    await SectionController.getSectionsByChapter(
      { params: { chapterId: "5" }, user: { id: 1, role: "user" } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sections.length, 1);
  } finally {
    pool.query = originalQuery;
    AppSetting.get = originalGetSetting;
  }
});
