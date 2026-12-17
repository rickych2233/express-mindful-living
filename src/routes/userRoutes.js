const express = require("express");
const rateLimit = require("express-rate-limit");
const UserController = require("../controllers/UserController");
const { authenticate, authorize } = require("../middleware/auth");

const router = express.Router();

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "terlalu banyak percobaan registrasi, coba lagi nanti" },
});

// Public: mobile registration + login happens via /api/auth.
router.post("/", registerLimiter, UserController.createUser);

// Admin-only user management.
const adminOnly = [authenticate, authorize("admin")];
router.get("/", adminOnly, UserController.getAllUsers);
router.get("/:id", adminOnly, UserController.getUserById);
router.put("/:id", adminOnly, UserController.updateUser);
router.delete("/:id", adminOnly, UserController.deleteUser);
router.patch("/:id/toggle-active", adminOnly, UserController.toggleUserActive);
router.patch("/:id/active", adminOnly, UserController.setUserActive);

module.exports = router;