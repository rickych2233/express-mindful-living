const express = require("express");
const Discussion = require("../models/Discussion");
const CommunityCategory = require("../models/CommunityCategory");
const DiscussionReply = require("../models/DiscussionReply");
const ReportedDiscussion = require("../models/ReportedDiscussion");
const { pool } = require("../config/database");
const { authenticate, authorize, optionalAuthenticate } = require("../middleware/auth");
const router = express.Router();

const adminOnly = [authenticate, authorize("admin")];

// Save the reply and the owner's notification together before attempting push.
async function createReply(discussionId, user, message) {
  const client = await pool.connect();
  let ownerId;
  let reply;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT user_id FROM discussions WHERE id = $1 FOR UPDATE", [discussionId]);
    if (!rows.length) {
      await client.query("ROLLBACK");
      return null;
    }
    reply = await DiscussionReply.create({ discussion_id: discussionId, name: user.name || user.email, message, date: new Date().toISOString(), user_id: user.id }, client);
    ownerId = rows[0].user_id;
    if (ownerId && String(ownerId) !== String(user.id)) {
      await client.query("INSERT INTO notifications (user_id, title, body, type, data) VALUES ($1, $2, $3, $4, $5)", [ownerId, "Balasan baru", `${user.name || user.email} membalas diskusi Anda`, "discussion_reply", JSON.stringify({ discussionId: String(discussionId) })]);
    } else {
      ownerId = null;
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  if (ownerId) {
    const { notifyUser } = require("../services/appwrite");
    notifyUser(ownerId, { title: "Balasan baru", body: `${user.name || user.email} membalas diskusi Anda`, data: { type: "discussion_reply", discussionId: String(discussionId) } }).catch(err => console.error("[push] reply notify failed:", err.message));
  }
  return reply;
}

async function ownsDiscussion(req, res, next) {
  const { rows } = await pool.query(
    "SELECT id FROM discussions WHERE id = $1 AND user_id = $2",
    [req.params.id, req.user.id],
  );
  if (rows.length === 0) {
    return res.status(404).json({ message: "Discussion not found" });
  }
  next();
}

async function ownsReply(req, res, next) {
  const { rows } = await pool.query(
    "SELECT id FROM discussion_replies WHERE id = $1 AND user_id = $2",
    [req.params.id, req.user.id],
  );
  if (rows.length === 0) {
    return res.status(404).json({ message: "Reply not found" });
  }
  next();
}

router.get("/discussions", optionalAuthenticate, async (req, res) => {
  try {
    const discussions = await Discussion.findAll(req.query, req.user ? req.user.id : null);
    res.json(discussions);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.post("/discussions", authenticate, async (req, res) => {
  try {
    const { message, category, category_color, chapter_id = null } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ message: "message harus diisi" });
    }
    if (
      chapter_id !== null &&
      (!Number.isInteger(chapter_id) || chapter_id < 1 || chapter_id > 2_147_483_647)
    ) {
      return res.status(400).json({
        message: "chapter_id harus berupa ID bab yang valid",
        field: "chapter_id",
      });
    }
    const discussion = await Discussion.create({
      name: req.user.name || req.user.email,
      avatar: null,
      message: String(message).trim(),
      date: new Date().toISOString(),
      category,
      category_color,
      resonated: 0,
      user_id: req.user.id,
      chapter_id,
    });
    if (!discussion) {
      return res.status(400).json({
        message: "chapter_id harus merujuk ke bab yang sudah dipublikasikan",
        field: "chapter_id",
      });
    }
    res.status(201).json(discussion);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/discussions/:id", authenticate, ownsDiscussion, async (req, res) => {
  try {
    // Only content fields are editable, never ownership or resonance counters.
    const { message, category, category_color } = req.body || {};
    const discussion = await Discussion.update(req.params.id, {
      message, category, category_color,
    });
    if (!discussion) return res.status(404).json({ message: "Discussion not found" });
    res.json(discussion);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete("/discussions/:id", authenticate, ownsDiscussion, async (req, res) => {
  try {
    const discussion = await Discussion.delete(req.params.id);
    if (!discussion) return res.status(404).json({ message: "Discussion not found" });
    res.json(discussion);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Categories Routes
router.get("/categories", async (req, res) => {
  try {
    const categories = await CommunityCategory.findAll();
    res.json(categories);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.post("/categories", adminOnly, async (req, res) => {
  try {
    const category = await CommunityCategory.create(req.body);
    res.status(201).json(category);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/categories/:id", adminOnly, async (req, res) => {
  try {
    const category = await CommunityCategory.update(req.params.id, req.body);
    if (!category) return res.status(404).json({ message: "Category not found" });
    res.json(category);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete("/categories/:id", adminOnly, async (req, res) => {
  try {
    const category = await CommunityCategory.delete(req.params.id);
    if (!category) return res.status(404).json({ message: "Category not found" });
    res.json(category);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Replies Routes
router.get("/replies", async (req, res) => {
  try {
    const replies = await DiscussionReply.findAll(req.query.discussion_id);
    res.json(replies);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Missing until now: mobile sends replies through here.
router.post("/replies", authenticate, async (req, res) => {
  try {
    const { discussion_id, message } = req.body || {};
    if (!discussion_id || !message || !String(message).trim()) {
      return res
        .status(400)
        .json({ message: "discussion_id dan message harus diisi" });
    }
    const reply = await createReply(discussion_id, req.user, String(message).trim());
    if (!reply) return res.status(404).json({ message: "Discussion not found" });
    res.status(201).json(reply);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/replies/:id", authenticate, ownsReply, async (req, res) => {
  try {
    const { message } = req.body || {};
    const reply = await DiscussionReply.update(req.params.id, { message });
    if (!reply) return res.status(404).json({ message: "Reply not found" });
    res.json(reply);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete("/replies/:id", authenticate, ownsReply, async (req, res) => {
  try {
    const reply = await DiscussionReply.delete(req.params.id);
    if (!reply) return res.status(404).json({ message: "Reply not found" });
    res.json(reply);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Reported Discussions Routes
router.get("/reported", adminOnly, async (req, res) => {
  try {
    const reported = await ReportedDiscussion.findAll();
    res.json(reported);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/reported/:id", adminOnly, async (req, res) => {
  try {
    const reported = await ReportedDiscussion.update(req.params.id, req.body);
    if (!reported) return res.status(404).json({ message: "Reported item not found" });
    res.json(reported);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/discussions/:id/replies", async (req, res) => res.json(await DiscussionReply.findAll(req.params.id)));
router.post("/discussions/:id/replies", authenticate, async (req, res) => {
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ message: "message harus diisi" });
  const reply = await createReply(req.params.id, req.user, message);
  if (!reply) return res.status(404).json({ message: "Discussion not found" });
  res.status(201).json(reply);
});
// Per-user like toggle. One transaction: SELECT ... FOR UPDATE serializes
// concurrent toggles on the same discussion (a double-tap cannot double-count),
// then insert-or-delete the (discussion_id, user_id) row and move the text
// counter only when that actually happened. Non-numeric/NULL/'' counter values
// read as 0; the decrement is floored at 0. No backfill: existing counters
// stay as the base.
router.post("/discussions/:id/resonate", authenticate, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const disc = await client.query("SELECT id FROM discussions WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!disc.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Discussion not found" });
    }
    const inserted = await client.query(
      "INSERT INTO discussion_resonances (discussion_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING discussion_id",
      [req.params.id, req.user.id]
    );
    const isResonated = inserted.rows.length > 0;
    if (!isResonated) {
      await client.query("DELETE FROM discussion_resonances WHERE discussion_id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    }
    const sign = isResonated ? "+ 1" : "- 1";
    const updated = await client.query(
      `UPDATE discussions SET resonated = GREATEST(CASE WHEN resonated ~ '^[0-9]+$' THEN resonated::int ELSE 0 END ${sign}, 0)::text WHERE id = $1 RETURNING resonated`,
      [req.params.id]
    );
    await client.query("COMMIT");
    res.json({ resonated: Number(updated.rows[0].resonated), is_resonated: isResonated });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ message: "Server error" });
  } finally {
    client.release();
  }
});
router.post("/discussions/:id/report", authenticate, async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (!reason) return res.status(400).json({ message: "reason harus diisi" });
  const { rows } = await pool.query(`INSERT INTO reported_discussions (user_id, discussion_message, reason, date, reported_user_name, reported_user_avatar, reported_by_name)
    SELECT $1, message, $2, NOW()::text, name, avatar, $3 FROM discussions WHERE id = $4 RETURNING id`, [req.user.id, reason, req.user.name || req.user.email, req.params.id]);
  if (!rows.length) return res.status(404).json({ message: "Discussion not found" });
  res.status(201).json({ message: "Discussion reported" });
});
module.exports = router;
