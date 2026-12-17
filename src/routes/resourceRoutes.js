const express = require("express");
const { authenticate, authorize } = require("../middleware/auth");
const adminOnly = [authenticate, authorize("admin")];

const Resource = require("../models/Resource");
const ResourceSuggestion = require("../models/ResourceSuggestion");
const { normalizeCategory, normalizeLink, SuggestionError } = require("../utils/resourceSuggestionInput");
const router = express.Router();
const reviewStatuses = new Set(["Suggested", "Approved", "Rejected"]);

router.get("/", async (req, res) => {
  try {
    const { status, category } = req.query;
    if (status !== undefined && status !== "Published") return res.json([]);
    if (category !== undefined && typeof category !== "string") {
      return res.status(400).json({ message: "category must be a string" });
    }
    const resources = await Resource.findAll({ category, status: "Published" });
    res.json(resources);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.post("/", adminOnly, async (req, res) => {
  try {
    const resource = await Resource.create(req.body);
    res.status(201).json(resource);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/:id", adminOnly, async (req, res) => {
  try {
    const resource = await Resource.update(req.params.id, req.body);
    if (!resource) return res.status(404).json({ message: "Resource not found" });
    res.json(resource);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

function handleSuggestionError(res, error) {
  if (error instanceof SuggestionError) {
    return res.status(error.status).json({ message: error.message, field: error.field });
  }
  console.error("Resource suggestion request failed", error.code || error.name);
  return res.status(500).json({ message: "Server error" });
}

function positiveId(value, field) {
  const id = Number(value);
  if (typeof value !== "string" || !/^\d+$/.test(value) ||
      !Number.isInteger(id) || id < 1 || id > 2147483647) {
    throw new SuggestionError(`Invalid ${field}.`, field);
  }
  return id;
}

router.post("/suggest", authenticate, async (req, res) => {
  try {
    const body = req.body || {};
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || [...title].length > 255 || title.includes("\0")) {
      throw new SuggestionError("Title must be 1–255 characters.", "title");
    }
    const category = normalizeCategory(body.category ?? body["?category"]);
    const link = normalizeLink(body.link);
    const suggestion = await ResourceSuggestion.create({ title, category, link, userId: req.user.id });
    return res.status(201).json(suggestion);
  } catch (error) {
    return handleSuggestionError(res, error);
  }
});

router.get("/suggestions", adminOnly, async (req, res) => {
  try {
    const before = req.query.before === undefined ? null : positiveId(req.query.before, "before");
    res.set("Cache-Control", "no-store");
    return res.json(await ResourceSuggestion.listPending(before));
  } catch (error) {
    return handleSuggestionError(res, error);
  }
});

router.patch("/suggestions/:id", adminOnly, async (req, res) => {
  try {
    const id = positiveId(req.params.id, "id");
    const { action, category, link, author } = req.body || {};
    if (action !== "approve" && action !== "reject") {
      throw new SuggestionError("Action must be approve or reject.", "action");
    }
    if (action === "approve" && author != null &&
        (typeof author !== "string" || [...author.trim()].length > 255 || author.includes("\0"))) {
      throw new SuggestionError("Author must be 255 characters or fewer.", "author");
    }
    return res.json(await ResourceSuggestion.review(id, req.user.id, { action, category, link, author }));
  } catch (error) {
    return handleSuggestionError(res, error);
  }
});

// Issue reports from the mobile app (audio/video/text/download/other).
router.post("/reports", authenticate, async (req, res) => {
  try {
    const { type, message } = req.body || {};
    if (!type) return res.status(400).json({ message: "type harus diisi" });
    const { pool } = require("../config/database");
    await pool.query(
      `CREATE TABLE IF NOT EXISTS issue_reports (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        type VARCHAR(50) NOT NULL,
        message TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`,
    );
    const { rows } = await pool.query(
      `INSERT INTO issue_reports (user_id, type, message)
       VALUES ($1, $2, $3) RETURNING *`,
      [req.user.id, type, message || null],
    );
    res.status(201).json(rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete("/:id", adminOnly, async (req, res) => {
  try {
    const resource = await Resource.delete(req.params.id);
    if (!resource) return res.status(404).json({ message: "Resource not found" });
    res.json(resource);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;
