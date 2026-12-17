const express = require("express");
const { pool } = require("../config/database");
const { authenticate } = require("../middleware/auth");

const router = express.Router();

const MAX_PG_INT = 2147483647;

function parsePositiveInt(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 && value <= MAX_PG_INT
      ? value
      : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PG_INT
      ? parsed
      : null;
  }
  return null;
}

async function ensureProgressTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_progress (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chapter_id INTEGER NOT NULL,
      section_id VARCHAR(64) NOT NULL DEFAULT '',
      completed BOOLEAN NOT NULL DEFAULT false,
      watched_seconds INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, chapter_id, section_id)
    )
  `);
}

// All progress rows of the caller.
router.get("/", authenticate, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.user?.id);
    if (!userId) {
      return res.status(401).json({ message: "pengguna tidak valid" });
    }
    const { rows } = await pool.query(
      `SELECT chapter_id, section_id, completed, watched_seconds, updated_at
       FROM user_progress WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId],
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Record chapter open / Home resume touch without clobbering completion or watched_seconds.
router.post("/opened", authenticate, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.user?.id);
    if (!userId) {
      return res.status(401).json({ message: "pengguna tidak valid" });
    }
    const chapterId = parsePositiveInt(req.body?.chapter_id);
    if (!chapterId) {
      return res
        .status(400)
        .json({ message: "chapter_id harus berupa bilangan bulat positif" });
    }

    const { rows } = await pool.query(
      `INSERT INTO user_progress (user_id, chapter_id, section_id, completed, watched_seconds, updated_at)
       SELECT $1, c.id, '', false, 0, clock_timestamp()
       FROM chapters c
       WHERE c.id = $2
       ON CONFLICT (user_id, chapter_id, section_id) DO UPDATE SET
         updated_at = clock_timestamp()
       RETURNING user_id, chapter_id, section_id, completed, watched_seconds, updated_at`,
      [userId, chapterId],
    );

    if (!rows.length) {
      return res.status(404).json({ message: "Chapter not found" });
    }

    res.status(200).json(rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Upsert one progress entry; ownership comes from the token.
router.put("/", authenticate, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.user?.id);
    if (!userId) {
      return res.status(401).json({ message: "pengguna tidak valid" });
    }
    const { chapter_id, section_id = "", completed, watched_seconds } =
      req.body || {};
    if (chapter_id === undefined || chapter_id === null) {
      return res.status(400).json({ message: "chapter_id harus diisi" });
    }
    const chapterId = parsePositiveInt(chapter_id);
    if (!chapterId) {
      return res
        .status(400)
        .json({ message: "chapter_id harus berupa bilangan bulat positif" });
    }
    const { rows } = await pool.query(
      `INSERT INTO user_progress (user_id, chapter_id, section_id, completed, watched_seconds)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, chapter_id, section_id) DO UPDATE SET
         completed = EXCLUDED.completed,
         watched_seconds = GREATEST(user_progress.watched_seconds, EXCLUDED.watched_seconds),
         updated_at = NOW()
       RETURNING *`,
      [
        userId,
        chapterId,
        String(section_id),
        Boolean(completed),
        Math.max(0, Number(watched_seconds) || 0),
      ],
    );
    res.json(rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = { router, ensureProgressTable };
