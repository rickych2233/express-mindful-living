# Deployment

The scripts in this directory are the versioned equivalents of the workspace deployment helpers.
Keep the frontend repository in the sibling directory `../admin-mindful-living`.

From the backend repository:

```sh
bash deployment/deploy-backend.sh
bash deployment/deploy-frontend.sh
```

Backend deployment runs Node and Rust tests (`npm test` and `cargo test --release`), uploads the release archive to `root@satyatech.org`, installs production Node dependencies in a staging directory, compiles `rust-server/target/release/satyatech-rust-server` on the server, checks existing section data, backs up the application and PostgreSQL database under `/var/backups/satyatech/$DEPLOY_RELEASE`, preserves the server `.env` and `uploads/`, restarts PM2 (`satyatech-api`), and verifies API health (`GET /api/health` -> `engine: "rust-axum"`). Frontend deployment backs up the current frontend, installs assets before switching `index.html`, and verifies the public response. Both scripts restore the application backup if post-install verification fails.

Requirements: authorized SSH access to `root@satyatech.org`, Node/npm and Rust (`cargo`/`rustc`) locally and remotely, remote PostgreSQL backup tools, nginx and PM2. Credentials are never included in the release archive.

`DEPLOY_RELEASE` can specify a unique release name shared by sequential backend and frontend deploys. Existing backup names cannot be overwritten.

`DEPLOYMENT-20261021.md` records the chapter/media release. `verification-production.json` contains only verification counts and translated example text. `fix-media-route.sh` documents the one-time nginx repair for that release; it is not run by the normal deploy scripts. The nginx template is a reference and must be adapted to the actual server directories and TLS configuration before use.

## Lesson: a fix in the repo is not a fix on the server (2026-11-23 incident)

The auth recursion fix (`nativeFetch` guard in `admin-mindful-living/src/auth.js`) sat in the repo for days while production kept serving the stale bundle (`index-sDmDeTtO.js`). Debugging kept running against localhost and stale dev servers, so every local fix "didn't work" — the broken surface was the deployed bundle the whole time.

Rules from that incident:

1. After changing frontend code, deploy and verify — never assume the repo fix reached production.
2. Verify the deployed artifact, not local files:
   ```sh
   curl -s https://admin.satyatech.org/ | grep -o 'index-[^"]*\.js'   # hash must change
   curl -s https://admin.satyatech.org/assets/<new-hash>.js | grep -c 'fetch.bind('  # marker must be > 0
   ```
   Note: minifiers rename local identifiers, so grep for minification-stable expressions (`fetch.bind(`), not local variable names (`nativeFetch`).
3. Debug against the real environment first: `curl` the production endpoint or run a real headless browser against it before touching localhost.
4. After every frontend deploy, hard-reload the browser (`Cmd+Shift+R`) — browser cache keeps serving the old bundle and makes the deploy look like it "did nothing".
5. Reproduce once with a headless browser (fill login, submit, capture console/page errors) to confirm the bug is dead — evidence beats theory.

Deployed fix: `20261123T061824Z`, backup at `/var/backups/satyatech/20261123T061824Z`.

## Rust Axum Backend Upgrade (`2026-12-08`)

Release `20261208T074900Z` introduced the native Rust (`Axum` + `tokio-postgres`) server in `rust-server/` in front of the Node companion worker (`127.0.0.1:3002`).

- **Process management:** PM2 service `satyatech-api` runs `index.js`, which initializes PostgreSQL tables on port `3002` and spawns `rust-server/target/release/satyatech-rust-server` on port `3001`.
- **Health verification:**
  ```sh
  curl -i https://admin.satyatech.org/api/health
  # Expect HTTP 200, header "x-engine: satyatech-rust-axum", and body {"engine":"rust-axum","postgres":true,"status":"ok"}
  ```
- **Emergency fallback to Node-only mode:** Set `DISABLE_RUST_SERVER=1` in `/var/www/satyatech/backend/.env` and run `pm2 restart satyatech-api --update-env`.
- **Backup location:** `/var/backups/satyatech/20261208T074900Z` (contains `backend.tar.gz` and `database.sql.gz`).
