# SatyaTech Mindful Living Backend (`express-mindful-living`)

Production backend for the SatyaTech Mindful Living mobile app and admin portal (`https://admin.satyatech.org/api`).

## Architecture

The service runs a two-tier hybrid architecture managed from `index.js` under PM2 (`satyatech-api`):

```
Client / Nginx (:443)
  -> Rust Axum Server (:3001, satyatech-rust-server)
       ├── Hot Read & Stream Routes (Direct PostgreSQL + Pre-compressed Gzip Bytes Cache)
       └── Mutations & SDK Side-Effects -> Node.js Companion Worker (127.0.0.1:3002)
```

1. **Primary Gateway (`rust-server/`, port `3001`):**
   - Built with Rust (`axum 0.7`, `tokio-postgres`, `deadpool-postgres`, `jsonwebtoken`, `flate2`).
   - Serves read-heavy and media-streaming endpoints directly from PostgreSQL (`mindful_living_db`) with an in-memory `Bytes` + pre-computed Gzip cache (`30s` TTL) and `x-engine: satyatech-rust-axum` / `x-cache: HIT|MISS` headers.
   - Enforces JWT verification, admin role checks, and chapter paywall logic (`freeChapterLimit` + `donation_amount` verification).
   - Streams `/uploads/*` media with HTTP `206 Partial Content` byte-range support, `X-Content-Type-Options: nosniff`, and CSP sandboxing.
2. **Companion Worker (`index.js`, port `3002`):**
   - Runs database schema initialization (`initDatabase()`) on startup, then spawns the compiled `satyatech-rust-server` binary on `PORT` (`3001`) if present.
   - Handles write mutations (`POST`, `PUT`, `PATCH`, `DELETE`) and Node SDK routes (`fluent-ffmpeg` audio/video transcoding on `/api/upload`, `nodemailer` email OTP on `/api/auth/otp/*`, `node-appwrite` push notifications, and `google-translate-api-x` on `/api/translate`).
   - Every successful mutation through the Rust proxy clears the Rust in-memory cache immediately (`0 ms` staleness after admin edits).
   - If the Rust binary is absent or `DISABLE_RUST_SERVER=1` is set, Express binds directly to `PORT` (`3001`) as a standalone fallback.

## Native Rust Endpoints (`rust-server/src/handlers.rs`)

| Route | Auth | Description |
| --- | --- | --- |
| `GET /` | Public | Root status (`engine: "rust-axum"`) |
| `GET /api/health` | Public | PostgreSQL pool + cache health (`postgres: true`, `cachedEntries`) |
| `GET /api/chapters` | Public | Chapters with nested sections, audio, video, and key points (cached raw + Gzip `Bytes`) |
| `GET /api/chapters/settings` | Public | Free chapter limit (`freeChapterLimit`) |
| `GET /api/chapters/:id` | Public | Single chapter detail with sections, audio, video, and key points |
| `GET /api/chapters/:chapterId/sections` | Optional JWT | Chapter sections with paywall check (`402 Payment Required` when locked) |
| `GET /api/practices` | Public | Mindful practices (optional `?category=` filter) |
| `GET /api/practices/categories` | Public | Distinct practice categories |
| `GET /api/resources` | Public | Learning resources (optional `?type=` and `?category=` filters) |
| `GET /api/media` | Public | Uploaded media library with usage references across chapters and sections |
| `GET /api/community/categories` | Public | Community forum categories |
| `GET /api/community/discussions` | Optional JWT | Discussions with `likes_count`, `replies_count`, and viewer `is_resonated` flag |
| `GET /api/community/replies` | Public | Replies for a discussion (`?discussionId=`) |
| `GET /api/note-categories` | Public | Note categories |
| `GET /api/notes` | JWT | User notes (`?category=` optional) |
| `GET /api/bookmarks` | JWT | User bookmarks (`?item_type=` optional) |
| `GET /api/progress` | JWT | User reading and practice progress |
| `GET /api/notifications` | JWT | User notifications + `unreadCount` |
| `GET /api/dashboard/stats` | Admin JWT | Admin dashboard KPI counts, donation totals, and recent activity |
| `GET /uploads/*` | Public | Static and byte-range (`206 Partial Content`) media streaming |

## Production Latency Benchmarks (`satyatech.org`)

Measured on `root@satyatech.org` (`https://admin.satyatech.org/api`):

| Endpoint | Node.js Express | Rust Axum (Cold DB) | Rust Axum (Warm Cache) | Speedup |
| --- | --- | --- | --- | --- |
| `GET /api/chapters` (`1.29 MB` JSON) | `310.49 ms` | `47.64 ms` | `1.86 ms` | `166.9x` |
| `GET /api/chapters/2/sections` (`1.07 MB` JSON) | `112.64 ms` | `25.47 ms` | `2.10 ms` | `53.6x` |
| `GET /api/media` (`945 KB` JSON) | `60.10 ms` | `15.28 ms` | `0.88 ms` | `68.3x` |
| `GET /api/practices` (`392 KB` JSON) | `35.88 ms` | `7.75 ms` | `0.74 ms` | `48.5x` |
| `GET /api/dashboard/stats` (`23` queries) | `29.55 ms` | `28.10 ms` | `1.63 ms` | `18.1x` |
| `GET /api/resources` (`143 KB` JSON) | `7.06 ms` | `3.40 ms` | `0.66 ms` | `10.7x` |
| `GET /api/community/discussions` | `5.21 ms` | `2.27 ms` | `0.76 ms` | `6.8x` |
| `GET /api/practices/categories` | `4.05 ms` | `1.30 ms` | `0.59 ms` | `6.8x` |

## Local Development & Testing

### Build and Test the Rust Server

```bash
cd rust-server
cargo test --release
cargo build --release
```

### Run Node Contract Tests

```bash
npm test
```

### Start Locally

```bash
npm start
```

When `rust-server/target/release/satyatech-rust-server` exists, `npm start` launches the Node companion worker on `127.0.0.1:3002` and the Rust Axum server on `0.0.0.0:3001`. Set `DISABLE_RUST_SERVER=1` to run Express alone on `3001`.

## Deployment

Run from the repository root:

```bash
bash deployment/deploy-backend.sh
```

See [`deployment/README.md`](deployment/README.md) for full deployment, backup, and rollback details.
