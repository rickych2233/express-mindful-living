const express = require("express");
const { authenticate, authorize } = require("../middleware/auth");
const {
  appwriteReady,
  notifyUser,
  sendPush,
  getAppwriteIds,
  getAllAppwriteIds,
} = require("../services/appwrite");

const { pool } = require("../config/database");
const router = express.Router();
const adminOnly = [authenticate, authorize("admin")];

/**
 * POST /api/notifications/send — admin push via Appwrite Messaging.
 * Body: { title, body, userId? } — without userId, sends to every user
 * that has logged in on the app (has an appwrite_id).
 */
router.post("/send", ...adminOnly, async (req, res) => {
  const { title, body, userId } = req.body || {};
  if (!title?.trim() || !body?.trim()) {
    return res.status(400).json({ message: "title dan body harus diisi" });
  }
  if (!appwriteReady()) {
    return res
      .status(503)
      .json({ message: "push notification belum dikonfigurasi di server" });
  }
  const payload = { title: title.trim(), body: body.trim(), data: { type: "broadcast" } };
  await pool.query("INSERT INTO notifications (user_id, title, body, type, data) VALUES ($1, $2, $3, 'broadcast', $4)", [userId || null, payload.title, payload.body, JSON.stringify(payload.data)]);
  const result = userId
    ? await notifyUser(Number(userId), payload)
    : await sendPush(await getAllAppwriteIds(), payload);
  res.json({ ...result, requested: userId ? "user" : "all" });
});

router.get("/", authenticate, async (req, res) => {
  const { rows } = await pool.query(`SELECT n.id, n.title, n.body, n.type, n.data, (r.user_id IS NOT NULL) AS is_read, n.created_at
    FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
    WHERE n.user_id IS NULL OR n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC`, [req.user.id]);
  res.json(rows);
});
router.post("/read-all", authenticate, async (req, res) => {
  const result = await pool.query(`INSERT INTO notification_reads (notification_id, user_id)
    SELECT n.id, $1 FROM notifications n WHERE n.user_id IS NULL OR n.user_id = $1
    ON CONFLICT DO NOTHING RETURNING notification_id`, [req.user.id]);
  res.json({ updated: result.rowCount });
});
router.patch("/:id/read", authenticate, async (req, res) => {
  const result = await pool.query(`INSERT INTO notification_reads (notification_id, user_id)
    SELECT id, $1 FROM notifications WHERE id = $2 AND (user_id IS NULL OR user_id = $1)
    ON CONFLICT (notification_id, user_id) DO UPDATE SET read_at = notification_reads.read_at RETURNING notification_id`, [req.user.id, req.params.id]);
  if (!result.rowCount) return res.status(404).json({ message: "Notification not found" });
  res.json({ id: result.rows[0].notification_id, is_read: true });
});
module.exports = router;
