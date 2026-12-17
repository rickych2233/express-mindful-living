const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const {
  AuthController,
  changePassword,
  me,
  updateProfile,
  entitlement,
  getAvatar,
  uploadAvatar,
} = require("../controllers/AuthController");
const { authenticate, authorize } = require("../middleware/auth");
const rateLimit = require("express-rate-limit");

const router = express.Router();
const uploadDir = path.join(__dirname, "../../uploads");
fs.mkdirSync(uploadDir, { recursive: true });
const EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const ext = EXT_BY_MIME[file.mimetype] || ".bin";
      cb(null, `avatar-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const validExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext);
    if (!EXT_BY_MIME[file.mimetype] || !validExt) {
      return cb(null, false);
    }
    cb(null, true);
  },
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

const EXEMPT_RATE_LIMIT_EMAILS = new Set([
  "adrianhalim@email.com",
  ...(process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
]);

function isRateLimitExempt(req) {
  const email = String(req.body?.email || req.user?.email || "")
    .trim()
    .toLowerCase();
  return Boolean(email && EXEMPT_RATE_LIMIT_EMAILS.has(email));
}

function rateLimitHandler(req, res, _next, options) {
  const resetMs =
    req.rateLimit?.resetTime instanceof Date
      ? req.rateLimit.resetTime.getTime()
      : Date.now() + options.windowMs;
  const retryAfter = Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
  res.setHeader("Retry-After", String(retryAfter));
  res.status(429).json({
    message: `Terlalu banyak percobaan login. Silakan coba lagi dalam ${retryAfter} detik.`,
    retryAfterSeconds: retryAfter,
  });
}

const loginLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  skip: isRateLimitExempt,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email = String(req.body?.email || "").trim().toLowerCase();
    return `${req.ip || "unknown"}:${email}`;
  },
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  handler: rateLimitHandler,
});

const credentialLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  skip: isRateLimitExempt,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  handler: rateLimitHandler,
});

const refreshLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  skip: isRateLimitExempt,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  handler: rateLimitHandler,
});

router.post("/login", loginLimiter, AuthController.login);
router.post("/social", loginLimiter, AuthController.social);
router.post("/refresh", refreshLimiter, AuthController.refresh);
router.post("/logout", authenticate, AuthController.logout);

// Push registration moved to Appwrite: the mobile app creates its Appwrite
// session directly, no device token reaches this API anymore.

router.post("/change-password", credentialLimiter, authenticate, changePassword);
router.get("/me", authenticate, me);
router.put("/profile", authenticate, updateProfile);
router.get("/entitlement", authenticate, entitlement);
router.get("/profile/avatar", authenticate, getAvatar);
router.put("/profile/avatar", authenticate, upload.single("file"), uploadAvatar);

const { OtpController } = require("../controllers/OtpController");

router.get("/otp/status", authenticate, authorize("admin"), OtpController.otpServerStatus);
router.post("/otp/request", credentialLimiter, OtpController.requestOtp);
router.post("/otp/verify", credentialLimiter, OtpController.verifyOtp);
router.post("/reset-password", credentialLimiter, OtpController.resetPassword);

module.exports = router;
