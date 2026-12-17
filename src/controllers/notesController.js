const { pool } = require("../config/database");
const jwt = require("jsonwebtoken");

const ACCESS_SECRET =
  process.env.AUTH_SECRET || "dev-only-secret-change-me-in-production";

/** Optional auth: resolves req.user when a valid token is present. */
async function attachUser(req, _res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, ACCESS_SECRET);
      req.user = { id: payload.sub, email: payload.email };
    } catch (_err) {
      // no user — public listing continues
    }
  }
  next();
}

function normalizeNote(row) {
  let categories = row.categories;
  if (typeof categories === "string") {
    try { categories = JSON.parse(categories); } catch { categories = []; }
  }
  return { ...row, categories: Array.isArray(categories) ? categories : [] };
}

const getNotes = async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM notes WHERE user_id = $1 ORDER BY id DESC", [req.user.id]);
    res.json(result.rows.map(normalizeNote));
  } catch (error) { res.status(500).json({ message: "Server error" }); }
};

const getBookmarks = async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM bookmarks WHERE user_id = $1 ORDER BY id DESC", [req.user.id]);
    res.json(result.rows);
  } catch (error) { res.status(500).json({ message: "Server error" }); }
};

const getCategories = async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM note_categories ORDER BY id ASC");
    if (result.rows.length === 0) {
      const mockCategories = [
        { name: "Awareness", color: "#F97316", amount: "2 discussions" },
        { name: "Key Concept", color: "#8B5CF6", amount: "1 discussion" },
        { name: "Personal Reflection", color: "#22C55E", amount: "2 discussions" },
        { name: "Scientific Evidence", color: "#D946EF", amount: "2 discussions" },
        { name: "Question", color: "#F59E0B", amount: "2 discussions" }
      ];
      for (const c of mockCategories) {
        await pool.query(
          "INSERT INTO note_categories (name, color, amount) VALUES ($1, $2, $3)",
          [c.name, c.color, c.amount]
        );
      }
      const newResult = await pool.query("SELECT * FROM note_categories ORDER BY id ASC");
      return res.json(newResult.rows);
    }
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const createCategory = async (req, res) => {
  try {
    const { name, color, amount } = req.body;
    const result = await pool.query(
      "INSERT INTO note_categories (name, color, amount) VALUES ($1, $2, $3) RETURNING *",
      [name, color, amount || "0 discussions"]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const updateCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, color, amount } = req.body;
    const result = await pool.query(
      "UPDATE note_categories SET name = $1, color = $2, amount = COALESCE($3, amount) WHERE id = $4 RETURNING *",
      [name, color, amount, id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "Category not found" });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query("DELETE FROM note_categories WHERE id = $1", [id]);
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// ---- User-scoped write endpoints (mobile) ----

const createNote = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: "login diperlukan" });
    const { note, highlighted_passage, chapter, section, categories } = req.body || {};
    if (!note || !String(note).trim()) {
      return res.status(400).json({ error: "note harus diisi" });
    }
    const result = await pool.query(
      `INSERT INTO notes (user_id, name, avatar, date, chapter, section, note, highlighted_passage, categories)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        req.user.id,
        req.user.email,
        null,
        new Date().toISOString().slice(0, 10),
        chapter || null,
        section || null,
        String(note).trim(),
        highlighted_passage || null,
        JSON.stringify(categories || []),
      ],
    );
    res.status(201).json(normalizeNote(result.rows[0]));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const updateNote = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: "login diperlukan" });
    const { id } = req.params;
    const { note, categories } = req.body || {};
    const result = await pool.query(
      `UPDATE notes SET note = COALESCE($1, note), categories = COALESCE($2, categories)
       WHERE id = $3 AND user_id = $4 RETURNING *`,
      [note ?? null, categories ? JSON.stringify(categories) : null, id, req.user.id],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "note tidak ditemukan" });
    res.json(normalizeNote(result.rows[0]));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteNote = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: "login diperlukan" });
    const result = await pool.query(
      "DELETE FROM notes WHERE id = $1 AND user_id = $2 RETURNING id",
      [req.params.id, req.user.id],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "note tidak ditemukan" });
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const createBookmark = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: "login diperlukan" });
    const { sentence, chapter, section } = req.body || {};
    if (!sentence || !String(sentence).trim()) {
      return res.status(400).json({ error: "sentence harus diisi" });
    }
    const result = await pool.query(
      `INSERT INTO bookmarks (user_id, sentence, chapter, section, date, amount)
       VALUES ($1, $2, $3, $4, $5, 0) RETURNING *`,
      [req.user.id, String(sentence).trim(), chapter || null, section || null, new Date().toISOString().slice(0, 10)],
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteBookmark = async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: "login diperlukan" });
    const result = await pool.query(
      "DELETE FROM bookmarks WHERE id = $1 AND user_id = $2 RETURNING id",
      [req.params.id, req.user.id],
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "bookmark tidak ditemukan" });
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  getNotes, getBookmarks, getCategories, createCategory, updateCategory, deleteCategory,
  createNote, updateNote, deleteNote, createBookmark, deleteBookmark, attachUser,
};

