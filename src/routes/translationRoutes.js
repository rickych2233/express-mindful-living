const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const TranslationController = require("../controllers/TranslationController");
const { authenticate, authorize } = require("../middleware/auth");

const translateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "terlalu banyak permintaan translasi, coba lagi nanti" },
});

router.post("/", translateLimiter, authenticate, authorize("admin"), TranslationController.translateText);

module.exports = router;
