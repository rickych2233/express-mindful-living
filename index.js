const dotenv = require("dotenv");
dotenv.config();

const express = require("express");
const cors = require("cors");
const { initDatabase } = require("./src/config/initDatabase");
const { pool } = require("./src/config/database");
const userRoutes = require("./src/routes/userRoutes");
const authRoutes = require("./src/routes/authRoutes");
const chapterRoutes = require("./src/routes/chapterRoutes");
const resourceRoutes = require("./src/routes/resourceRoutes");
const practiceRoutes = require("./src/routes/practiceRoutes");
const roleRoutes = require("./src/routes/roleRoutes");
const communityRoutes = require("./src/routes/communityRoutes");
const mediaRoutes = require("./src/routes/mediaRoutes");
const notesRoutes = require("./src/routes/notesRoutes");
const uploadRoutes = require("./src/routes/uploadRoutes");
const dashboardRoutes = require("./src/routes/dashboardRoutes");
const translationRoutes = require("./src/routes/translationRoutes");
const notificationRoutes = require("./src/routes/notificationRoutes");
const path = require("path");

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 3001;
const isProd = process.env.NODE_ENV === "production";

// Support multiple allowed origins for CORS
const prodOrigins = [
  "https://admin.satyatech.org",
  "https://satyatech.org",
  "https://www.satyatech.org",
];
const devOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://187.124.129.55",
  "http://admin.satyatech.org",
  "http://satyatech.org",
  "http://www.satyatech.org",
];
const allowedOrigins = Array.from(
  new Set([
    ...prodOrigins,
    ...(isProd ? [] : devOrigins),
    ...(process.env.FRONTEND_ORIGIN || "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
  ])
);
const subdomainPattern = /^https?:\/\/([a-z0-9-]+\.)?satyatech\.org$/i;

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (mobile apps, curl, same-origin GETs, etc.)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin) || (!isProd && subdomainPattern.test(origin))) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    exposedHeaders: ["RateLimit-Reset", "Retry-After"],
  })
);
const cookieParser = require("cookie-parser");
app.use(cookieParser());
// Baseline security headers (helmet-lite).
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));

app.get("/", (req, res) => {
  res.send("API auth Express + PostgreSQL aktif");
});

const { ensureRefreshTable } = require("./src/controllers/AuthController");
const { authenticate, authorize } = require("./src/middleware/auth");

const { router: progressRoutes, ensureProgressTable } = require("./src/routes/progressRoutes");
app.use("/api/auth", authRoutes);
app.use("/api/progress", progressRoutes);
app.use("/api/users", userRoutes);
// Content management: reads are public for the mobile app, writes are
// admin only (role via ADMIN_EMAILS env). Route files keep their own
// GET handlers public and mutations behind the guard below.
const adminOnly = [authenticate, authorize("admin")];
app.use("/api/chapters", chapterRoutes);
app.use("/api/resources", resourceRoutes);
app.use("/api/practices", practiceRoutes);
app.use("/api/roles", adminOnly, roleRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/upload", adminOnly, uploadRoutes);
app.use("/api/dashboard", adminOnly, dashboardRoutes);
app.use("/api/community", communityRoutes);
app.use("/api", notesRoutes); // Provides /api/notes, /api/bookmarks, /api/note-categories
app.use("/api/translate", translationRoutes);
app.use("/api/notifications", notificationRoutes);
app.use(
  "/uploads",
  express.static(path.join(__dirname, "uploads"), {
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    },
  }),
);
(async () => {
  try {
    await initDatabase();
    await ensureRefreshTable();
    const { ensureCodesTable } = require("./src/controllers/OtpController");
    await ensureCodesTable();
    await ensureProgressTable();
    const { ensureRoles } = require("./src/middleware/auth");
    await ensureRoles();
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT
    `);
    const fs = require("fs");
    const { spawn } = require("child_process");
    const rustBin = path.join(
      __dirname,
      "rust-server",
      "target",
      "release",
      "satyatech-rust-api",
    );
    const useRustGateway =
      process.env.DISABLE_RUST_GATEWAY !== "1" && fs.existsSync(rustBin);
    const internalNodePort = Number(process.env.INTERNAL_NODE_PORT) || 3002;
    const listenPort = useRustGateway ? internalNodePort : PORT;

    app.listen(listenPort, () => {
      console.log(`Server berjalan di port ${listenPort}`);
      if (useRustGateway) {
        let shuttingDown = false;
        let rustProc = null;
        const startRust = () => {
          rustProc = spawn(rustBin, [], {
            cwd: __dirname,
            env: {
              ...process.env,
              PORT: String(PORT),
              INTERNAL_NODE_PORT: String(internalNodePort),
            },
            stdio: "inherit",
          });
          rustProc.on("exit", (code) => {
            if (!shuttingDown) {
              console.error(`Rust Axum server exited (${code}); restarting in 1s`);
              setTimeout(startRust, 1000);
            }
          });
        };
        startRust();
        const cleanup = () => {
          shuttingDown = true;
          if (rustProc && !rustProc.killed) {
            rustProc.kill("SIGTERM");
          }
        };
        process.on("SIGTERM", () => {
          cleanup();
          process.exit(0);
        });
        process.on("SIGINT", () => {
          cleanup();
          process.exit(0);
        });
        process.on("exit", cleanup);
      }
    });
  } catch (error) {
    console.error("FAILED_TO_START_SERVER", error);
  }
})();