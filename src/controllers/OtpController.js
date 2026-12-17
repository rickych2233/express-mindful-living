const crypto = require("crypto");
const tls = require("tls");
const net = require("net");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const { pool } = require("../config/database");
const User = require("../models/User");
const { signAccessToken } = require("../middleware/auth");
const { issueRefreshToken, publicUser } = require("./AuthController");
const { sessionForUser } = require("../services/appwrite");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const OTP_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;

function createMailer() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 465,
    secure: process.env.SMTP_SECURE !== "false",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

let mailer = createMailer();

/**
 * Verifies the POP3 mailbox connection & credentials (POP3S 995 / POP3 110)
 * for the configured OTP mail account (noreply@satyatech.org).
 */
function verifyPop3Server({ timeoutMs = 6000 } = {}) {
  const host = process.env.POP3_HOST || process.env.SMTP_HOST || "mail.satyatech.org";
  const port = Number(process.env.POP3_PORT) || 995;
  const secure = (process.env.POP3_SECURE ?? "true") !== "false";
  const user = process.env.POP3_USER || process.env.SMTP_USER;
  const pass = process.env.POP3_PASS || process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    return Promise.resolve({ ok: false, reason: "POP3 credentials not configured" });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      resolve(result);
    };

    const sock = secure
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    const timer = setTimeout(() => {
      finish({ ok: false, host, port, secure, reason: "POP3 timeout" });
    }, timeoutMs);

    let step = 0;
    let buf = "";
    const send = (cmd) => sock.write(`${cmd}\r\n`);

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\n")) return;
      const line = buf.trim();
      buf = "";

      if (line.startsWith("-ERR")) {
        return finish({ ok: false, host, port, secure, step, reason: line });
      }
      if (!line.startsWith("+OK")) return;

      if (step === 0) {
        step = 1;
        send(`USER ${user}`);
      } else if (step === 1) {
        step = 2;
        send(`PASS ${pass}`);
      } else if (step === 2) {
        step = 3;
        send("STAT");
      } else if (step === 3) {
        const parts = line.split(/\s+/);
        const messages = Number(parts[1] || 0);
        const octets = Number(parts[2] || 0);
        step = 4;
        send("QUIT");
        return finish({
          ok: true,
          host,
          port,
          secure,
          mailbox: user,
          messages,
          octets,
        });
      }
    });

    sock.on("error", (err) => {
      finish({ ok: false, host, port, secure, reason: err.message });
    });
  });
}

async function ensureCodesTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_codes (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) NOT NULL,
      purpose VARCHAR(20) NOT NULL,
      code_hash VARCHAR(64) NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  // Verify POP3 + SMTP mail server health asynchronously on boot so app.listen() is never delayed
  setImmediate(async () => {
    try {
      const pop3Status = await verifyPop3Server();
      if (mailer) {
        await mailer.verify();
      }
      console.log(
        `[OTP Mail Server] SMTP=${Boolean(mailer)} POP3=${pop3Status.ok} (${pop3Status.mailbox || "unconfigured"} @ ${pop3Status.host}:${pop3Status.port})`,
      );
    } catch (err) {
      console.error("[OTP Mail Server] Startup verification warning:", err.message);
    }
  });
}

async function issueCode(email, purpose) {
  const code = String(crypto.randomInt(100000, 1000000));
  const normalized = String(email).trim().toLowerCase();
  await pool.query(
    `UPDATE auth_codes SET used_at = NOW() WHERE email = $1 AND purpose = $2 AND used_at IS NULL`,
    [normalized, purpose],
  );
  await pool.query(
    `INSERT INTO auth_codes (email, purpose, code_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '${OTP_TTL_MINUTES} minutes')`,
    [normalized, purpose, sha256(code)],
  );
  return code;
}

async function sendMail(to, subject, text, html) {
  if (!mailer) {
    mailer = createMailer();
  }
  if (!mailer) {
    console.log(`[OTP] (dev, no SMTP) ${subject} → ${to}: ${text}`);
    return false;
  }
  const pop3 = await verifyPop3Server();
  if (!pop3.ok) {
    console.warn("[OTP] POP3 check warning before send:", pop3.reason);
  }
  await mailer.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    replyTo: "contact@satyatech.org",
    to,
    subject,
    text,
    html,
  });
  return true;
}

function buildOtpEmail(code, purpose) {
  const isReset = purpose === "reset";
  const title = isReset ? "SatyaTech Password Reset Code" : "SatyaTech Account Activation Code";
  const subtitle = isReset
    ? "Use the 6-digit verification code below to reset your SatyaTech account password:"
    : "Use the 6-digit verification code below to activate your SatyaTech account:";
  const text = `Your SatyaTech verification code is: ${code} (valid for ${OTP_TTL_MINUTES} minutes)`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1c1917; background: #fafaf9; border-radius: 12px; border: 1px solid #e7e5e4;">
      <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a;">${title}</h2>
      <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #44403c;">${subtitle}</p>
      <div style="padding: 16px 20px; text-align: center; background: #ffffff; border-radius: 10px; border: 1px solid #d6d3d1; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #0f172a;">
        ${code}
      </div>
      <p style="margin: 20px 0 0; font-size: 12px; color: #78716c;">
        This code expires in ${OTP_TTL_MINUTES} minutes. If you did not request this code, please ignore this email.
      </p>
    </div>
  `;
  return { subject: title, text, html };
}

/**
 * GET /api/auth/otp/status
 * Checks live POP3S (995) and SMTPS (465) status on mail.satyatech.org.
 */
async function otpServerStatus(_req, res) {
  const pop3 = await verifyPop3Server();
  let smtp = {
    ok: false,
    host: process.env.SMTP_HOST || null,
    port: Number(process.env.SMTP_PORT) || 465,
    user: process.env.SMTP_USER || null,
  };
  try {
    if (!mailer) mailer = createMailer();
    if (mailer) {
      await mailer.verify();
      smtp.ok = true;
    }
  } catch (err) {
    smtp.reason = err.message;
  }
  const healthy = Boolean(pop3.ok && smtp.ok);
  return res.status(healthy ? 200 : 503).json({
    ok: healthy,
    pop3,
    smtp,
  });
}

/**
 * POST /api/auth/otp/request { email, purpose: "activate" | "activation" | "reset" }
 * Always answers 200 so the endpoint can't be used to enumerate accounts.
 */
async function requestOtp(req, res) {
  try {
    const rawEmail = req.body?.email;
    const purpose = req.body?.purpose === "activation" ? "activate" : req.body?.purpose;
    if (!rawEmail || !["activate", "reset"].includes(purpose)) {
      return res.status(400).json({ message: "Email and purpose (activate or reset) are required" });
    }
    const email = String(rawEmail).trim().toLowerCase();
    const user = await User.findByEmail(email);
    // Do not issue OTP codes to admin-suspended accounts (verified users with active = false).
    const isAdminDisabled = Boolean(user && user.email_verified !== false && user.active === false);
    if (user && !isAdminDisabled) {
      const code = await issueCode(email, purpose);
      const { subject, text, html } = buildOtpEmail(code, purpose);
      const sent = await sendMail(user.email, subject, text, html);
      if (!sent && process.env.NODE_ENV !== "production") {
        return res.json({ message: "SMTP not configured — dev code", devCode: code });
      }
    }
    return res.json({ message: "If an account exists for this email, a verification code has been sent" });
  } catch (err) {
    console.error("REQUEST_OTP_ERROR", err);
    return res.status(500).json({ message: "Failed to send verification code" });
  }
}

/**
 * POST /api/auth/otp/verify { email, code, purpose?: "activate" | "activation" | "reset" }
 * Marks the account active and logs the user in (for activation), or validates reset code.
 */
async function verifyOtp(req, res) {
  try {
    const rawEmail = req.body?.email;
    const code = req.body?.code;
    const purpose = req.body?.purpose === "reset" ? "reset" : "activate";
    if (!rawEmail || !code) {
      return res.status(400).json({ message: "Email and verification code are required" });
    }
    const email = String(rawEmail).trim().toLowerCase();
    const cleanCode = String(code).trim();

    if (purpose === "reset") {
      const { rows } = await pool.query(
        `SELECT * FROM auth_codes WHERE email = $1 AND purpose = $2 AND used_at IS NULL ORDER BY id DESC LIMIT 1`,
        [email, purpose],
      );
      const row = rows[0];
      if (!row || new Date(row.expires_at) < new Date() || row.attempts >= MAX_ATTEMPTS) {
        return res.status(401).json({ message: "Invalid or expired verification code" });
      }
      if (row.code_hash !== sha256(cleanCode)) {
        await pool.query("UPDATE auth_codes SET attempts = attempts + 1 WHERE id = $1", [row.id]);
        return res.status(401).json({ message: "Invalid or expired verification code" });
      }
      return res.json({ message: "Verification code is valid", verified: true });
    }

    const existing = await User.findByEmail(email);
    if (!existing || (existing.email_verified !== false && existing.active === false)) {
      return res.status(401).json({ message: "Invalid or expired verification code" });
    }

    const ok = await consumeCode(email, "activate", cleanCode);
    if (!ok) return res.status(401).json({ message: "Invalid or expired verification code" });

    await pool.query(`UPDATE users SET active = true, email_verified = true WHERE lower(email) = lower($1)`, [email]);
    const user = await User.findByEmail(email);
    const rawRefresh = await issueRefreshToken(user.id);
    return res.json({
      message: "Account verified successfully",
      verified: true,
      accessToken: signAccessToken(user),
      refreshToken: rawRefresh,
      appwriteSession: await sessionForUser(user),
      user: publicUser(user),
    });
  } catch (err) {
    console.error("VERIFY_OTP_ERROR", err);
    return res.status(500).json({ message: "Failed to verify code" });
  }
}

/**
 * POST /api/auth/reset-password { email, code, newPassword }
 */
async function resetPassword(req, res) {
  try {
    const { email: rawEmail, code, newPassword } = req.body || {};
    if (!rawEmail || !code || !newPassword) {
      return res.status(400).json({ message: "Email, verification code, and new password are required" });
    }
    if (String(newPassword).length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }
    const email = String(rawEmail).trim().toLowerCase();
    const existing = await User.findByEmail(email);
    if (!existing || (existing.email_verified !== false && existing.active === false)) {
      return res.status(401).json({ message: "Invalid or expired verification code" });
    }
    const ok = await consumeCode(email, "reset", String(code).trim());
    if (!ok) return res.status(401).json({ message: "Invalid or expired verification code" });

    const hash = await bcrypt.hash(newPassword, 12);
    await pool.query(
      `UPDATE users SET password_hash = $1, active = true, email_verified = true WHERE lower(email) = lower($2)`,
      [hash, email],
    );
    await pool.query(
      `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = (SELECT id FROM users WHERE lower(email) = lower($1))`,
      [email],
    );
    return res.json({ message: "Password updated successfully" });
  } catch (err) {
    console.error("RESET_PASSWORD_ERROR", err);
    return res.status(500).json({ message: "Failed to reset password" });
  }
}

/** Single-use code check with attempt throttling. */
async function consumeCode(email, purpose, code) {
  const normalized = String(email).trim().toLowerCase();
  const { rows } = await pool.query(
    `SELECT * FROM auth_codes
     WHERE email = $1 AND purpose = $2 AND used_at IS NULL
     ORDER BY id DESC LIMIT 1`,
    [normalized, purpose],
  );
  const row = rows[0];
  if (!row) return false;
  if (new Date(row.expires_at) < new Date()) return false;
  if (row.attempts >= MAX_ATTEMPTS) {
    await pool.query(`UPDATE auth_codes SET used_at = NOW() WHERE id = $1`, [row.id]);
    return false;
  }
  if (row.code_hash !== sha256(String(code).trim())) {
    await pool.query(`UPDATE auth_codes SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
    return false;
  }
  await pool.query(`UPDATE auth_codes SET used_at = NOW() WHERE id = $1`, [row.id]);
  return true;
}

module.exports = {
  OtpController: { requestOtp, verifyOtp, resetPassword, otpServerStatus },
  ensureCodesTable,
  verifyPop3Server,
};
