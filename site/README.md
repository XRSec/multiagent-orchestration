<!--
Purpose: Operator deployment guide for the MBot Stack Visualizer static site (`site/`).
Context: Primary Cloudflare Workers Static Assets (`https://mbot.xrsec.fun/`) + Vercel and GitHub Pages fallbacks.
Prerequisites: Node >= 22.18 (for tests), Wrangler CLI (for Workers deploy), or Python 3 (for local preview).
-->

# MBot Stack Visualizer (`site/`)

Self-contained static visualization of the full-chain agent tool-calling architecture (`Gemini Chat -> Aura MCP -> PI Agent + MBot MCP + Castor`). Zero build step, zero external runtime CDNs, and strictly relative asset paths.

## 1. Cloudflare Workers Static Assets (Primary Host — `https://mbot.xrsec.fun/`)

Primary production hosting runs on Cloudflare Workers Static Assets via [site/wrangler.jsonc](./wrangler.jsonc), bound to `mbot.xrsec.fun` with `"custom_domain": true`, `"workers_dev": true`, and `"assets": { "directory": ".", "not_found_handling": "single-page-application" }`.

- **Asset Exclusion**: [site/.assetsignore](./.assetsignore) excludes `tests/`, `README.md`, `wrangler.jsonc`, `vercel.json`, and `CNAME.example` so test suites and host configs are never uploaded to the public Worker bundle.
- **Deploy**: Run from `site/` once verification passes and Cloudflare auth is active:

```bash
cd site && wrangler deploy
# or
cd site && npx wrangler deploy
```

- **Repository Link**: Set the GitHub repository top-right **About -> Website** field to `https://mbot.xrsec.fun/`.

## 2. Local Preview & Verification

Serve `site/` from any static HTTP server (ES modules require HTTP rather than `file://`):

```bash
python3 -m http.server -d site 4173
# or
npx serve site -l 4173
```

Open `http://localhost:4173/`. Run the unit and static-integrity test suite with:

```bash
node --test site/tests/trace-engine.test.mjs
```

## 3. Fallback 1: Vercel

Configured via [site/vercel.json](./vercel.json) (`cleanUrls: true` and static cache/security headers).

1. Import the repository in Vercel and set **Root Directory** to `site`.
2. Set **Framework Preset** to `Other` and leave **Build Command** and **Output Directory** empty (static root).
3. Attach your custom domain under **Project Settings -> Domains** and configure the suggested `CNAME` or `A` DNS records.

## 4. Fallback 2: GitHub Pages (GitHub Actions)

Workflow [.github/workflows/deploy-pages.yml](../.github/workflows/deploy-pages.yml) publishes `site/` directly on pushes to `main` touching `site/**` or the workflow file, and supports `workflow_dispatch`.

1. Open **Repository Settings -> Pages -> Build and deployment** and set **Source** to **GitHub Actions**.
2. Push to `main` or trigger **Deploy MBot Stack Site to GitHub Pages** manually under **Actions**.
3. **Custom Domain (Optional)**:
   - Copy [site/CNAME.example](./CNAME.example) to `site/CNAME` and replace `mbot.example.com` with your subdomain.
   - Add a DNS `CNAME` record pointing your subdomain to `<owner>.github.io`.
   - Enable **Enforce HTTPS** in GitHub Pages settings.

## 5. Zero-CDN & Relative Path Guarantee

- `site/index.html` loads `./styles/tokens.css`, `./styles/layout.css`, `./styles/visualizer.css`, and `./src/app.js` using relative `./` paths.
- Works identically under custom domain root paths (`https://mbot.xrsec.fun/`) and project subpaths (`/multiagent-orchestration/`) without base-path rewriting.
- Zero runtime requests to external font, icon, or script CDNs (`fonts.googleapis.com`, `unpkg.com`, `jsdelivr`, `cdnjs`).
