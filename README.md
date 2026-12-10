# WAQAS CLOUD
**Tagline:** *Your Projects. Your Cloud. Your Control.*

A full-stack, Railway-inspired cloud hosting web application and installable Progressive Web App (PWA) built with React, TypeScript, Express, PostgreSQL, Redis, and Docker deployment workers.

---

## Free Local Development Mode (Beginner-Friendly Quick Start)

You do **not** need to generate secret keys, install PostgreSQL, or install Redis just to start WAQAS CLOUD locally.

1. **Install Node.js 22+** (free from https://nodejs.org/).
2. **Install dependencies:**
   ```bash
   npm install
   ```
3. **Start the app:**
   ```bash
   npm run dev
   ```
4. **Open in your browser:** `http://localhost:3000`
   - Create your first account on the Sign Up screen — it automatically becomes **Super Admin**.
   - `SESSION_SECRET` and `ENCRYPTION_SECRET` are auto-generated and persisted securely in the control-plane database when omitted from `.env`.
   - Control-plane data automatically uses built-in local SQLite (`data/waqas-cloud.sqlite`) when PostgreSQL is not configured.
   - Background jobs automatically use the built-in local DB queue when Redis is not configured.
   - Docker deployment and managed PostgreSQL container features are **gracefully disabled** with clear status messages if Docker is not installed—no fake deployments or fake metrics are ever simulated.

---

## One-Time GitHub App Setup (Platform Owner Only)

Ordinary WAQAS CLOUD users do **not** create OAuth apps. Configure one GitHub App on the server:

1. Open [GitHub Developer Settings → GitHub Apps → New GitHub App](https://github.com/settings/apps/new).
2. Set **Homepage URL** to your WAQAS CLOUD URL.
3. Set **Callback URL** to `<YOUR_APP_URL>/api/github/callback` and enable **Request user authorization (OAuth) during installation**.
4. Set **Webhook URL** to `<YOUR_APP_URL>/api/github/webhook` and generate a strong **Webhook secret**.
5. Grant **Repository permissions**: `Metadata: Read-only` and `Contents: Read-only`. Subscribe to **Push** events.
6. Generate a **Private Key** (`.pem`) and configure server environment variables:
   ```env
   GITHUB_APP_ID=your_app_id
   GITHUB_APP_SLUG=your-app-slug
   GITHUB_CLIENT_ID=your_client_id
   GITHUB_CLIENT_SECRET=your_client_secret
   GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
   GITHUB_WEBHOOK_SECRET=your_webhook_secret
   GITHUB_CALLBACK_URL=https://your-domain.com/api/github/callback
   ```
7. Restart the server. Users can now click **Connect GitHub**, authorize/install on GitHub, select repositories and branches, and deploy.

---

## Database & Production Upgrades

### Connect Real PostgreSQL & Redis
1. Copy `.env.example` to `.env` and fill in:
   - `NODE_ENV=production`
   - `APP_URL=https://your-domain.com`
   - `FRONTEND_ORIGIN=https://your-domain.com`
   - `SESSION_SECRET` & `ENCRYPTION_SECRET` (32+ random characters each)
   - `DATABASE_URL` (or `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`)
   - `REDIS_URL=redis://localhost:6379`
2. Run PostgreSQL migrations:
   ```bash
   npm run migrate
   ```
3. Build and start:
   ```bash
   npm run build
   npm start
   ```

Or run the entire production stack via Docker Compose:
```bash
docker compose up -d --build
```

## ZIP-to-Web-App Deployment Module

Upload any GitHub `.zip` download or zipped project archive via **Deploy ZIP** on the dashboard:
- Validates archive magic bytes, rejects Zip-Slip path traversal, symlinks, and decompression bombs.
- Extracts into user-isolated server workspaces (`WAQAS_UPLOAD_DIR`) and auto-unwraps GitHub top-level directories (`repo-main/`).
- Detects React, Vite, Next.js, Node.js, Python (FastAPI/Flask/Django), static HTML/CSS/JS, and Dockerfile projects.
- Executes builds strictly inside isolated Docker containers with `--cpus`, `--memory`, `--pids-limit`, and `--security-opt no-new-privileges` (or disables gracefully with transparent logs if Docker Engine is not running).
- Optional wildcard HTTPS routing: configure `PUBLIC_PROXY_BASE_DOMAIN=apps.yourdomain.com` behind Caddy/Nginx/Traefik for automatic `https://<container>.apps.yourdomain.com` URLs.

---

## Verification & Testing

```bash
npm run lint    # TypeScript type-check
npm run build   # Vite production + PWA Service Worker build
npm test        # Cryptographic, DB, telemetry, and audit log verification
```
