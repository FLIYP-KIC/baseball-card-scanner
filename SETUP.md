# Setup — accounts & credentials for Phase 1

Work through these four services, filling `.env` as you go (`cp .env.example .env`).
Google Sheets is listed in `.env.example` but is **not needed yet** — the export
script comes in a later session.

## 1. Cloudflare R2 (photo storage)

1. Sign in / sign up at [dash.cloudflare.com](https://dash.cloudflare.com) → **R2 Object Storage** in the sidebar.
   - R2 requires enabling billing (card on file) even for the free tier. Free tier: 10 GB-month storage, no egress fees. ~3,000 cards × 2 photos ≈ 10–15 GB, so worst case a few cents/month beyond free.
2. **Create bucket** → name it `card-photos` (location: Automatic).
3. Copy your **Account ID** (shown on the R2 overview page, right side) → `R2_ACCOUNT_ID`.
4. R2 overview → **Manage R2 API Tokens** → **Create API Token**:
   - Permissions: **Object Read & Write**
   - Scope: apply to specific bucket → `card-photos`
   - Copy **Access Key ID** → `R2_ACCESS_KEY_ID`, **Secret Access Key** → `R2_SECRET_ACCESS_KEY` (shown once).
5. `R2_BUCKET=card-photos`.

## 2. Neon (Postgres)

1. Sign up at [console.neon.tech](https://console.neon.tech) (free tier is plenty — this is thousands of rows, not gigabytes).
2. **Create project** → name `card-pipeline`, pick the region closest to you, default Postgres version.
3. On the project dashboard → **Connect** → copy the **pooled connection string** (`postgresql://…-pooler…/neondb?sslmode=require`) → `NEON_DATABASE_URL`.
4. Apply the schema: `npm run db:migrate` (creates `boxes`, `cards`, `checklist`, `valuations`). Run once — re-running errors loudly on "already exists", which is expected.

## 3. Trigger.dev (task orchestration)

1. Sign up at [cloud.trigger.dev](https://cloud.trigger.dev) (free tier covers this volume).
2. Create an org and a project named `card-pipeline`.
3. Copy the **project ref** (starts `proj_`) → paste into `trigger.config.ts` replacing the placeholder.
4. Project → **API Keys** → copy the **Dev** key (`tr_dev_…`) → `TRIGGER_SECRET_KEY`.
5. For deployed (non-dev) runs later, the task also needs env vars set in the Trigger.dev dashboard: **Environment Variables** → add `ANTHROPIC_API_KEY` and `NEON_DATABASE_URL`. For local `npm run trigger:dev`, your `.env` is used automatically.
6. Start the dev server via `npm run trigger:dev` (uses the exact CLI version pinned in this repo — `@trigger.dev/sdk`, `trigger.dev`, and `@trigger.dev/build` are all kept on the same version deliberately, since a CLI/SDK version mismatch breaks `dev`/`deploy`). Verified working: it builds the worker and reports `Local worker ready` using just the `.env` secret key — no separate browser login needed.

## 4. Anthropic (vision identification)

1. [console.anthropic.com](https://console.anthropic.com) → **API Keys** → create key → `ANTHROPIC_API_KEY`.
2. Pay-as-you-go: a 10–20 card test batch is well under $1. The full 1,000–3,000 card collection is roughly $30–50 of vision calls at Sonnet pricing.

## 5. Google Sheets — defer

Needed only for the review export (Phase 1 Step 7, not built yet). It will want a
Google Cloud service account with the Sheets API enabled; leave
`GOOGLE_SHEETS_CREDENTIALS` blank until then.

---

## Getting photos off the iPhone

HEIC is handled natively (converted via macOS's built-in `sips`), so **no camera
settings need to change** — shoot in the default format. What matters is that the
transfer preserves the original files and their EXIF timestamps, which the
front/back pairing relies on:

- **AirDrop** — easiest; preserves HEIC + EXIF. ✅
- **USB cable + Image Capture** (or Photos export "Unmodified Original") ✅
- **iCloud Drive / Photos download originals** ✅
- **iMessage / WhatsApp / email** ❌ — these recompress and strip EXIF; pairing
  falls back to filename order, which those apps also mangle.

Either iPhone transfer setting (Settings → Photos → Transfer to Mac or PC:
Automatic *or* Keep Originals) works — the pipeline accepts both JPEG and HEIC.

## Per-box batch workflow

0. One-time: `.env` filled in, `npm run db:migrate` and `npm run db:seed` run
   once, real `proj_…` ref in `trigger.config.ts`.
1. Shoot per the capture protocol: one box at a time; front then back
   immediately for every card; delete bad shots *before* the next card.
2. Transfer photos into a folder per box (AirDrop / cable / iCloud — not
   messaging apps). The folder must contain **only** not-yet-uploaded photos.
3. `npm run upload -- "<folder>" <boxNumber> <startSeq>` — e.g.
   `npm run upload -- ~/Documents/Images/Baseball\ Cards/Box\ 2 02 1`.
   Check the printed front/back mapping looks right. Do **not** drag photos
   into the R2 dashboard — that skips pairing, naming, rotation, and resize.
4. In a second terminal: `npm run trigger:dev` (leave it running).
5. `npm run enqueue -- <boxNumber>` — inserts card rows and queues
   identification. Watch runs in the Trigger.dev dashboard.
6. When the batch finishes: `npm run checklist:match` — flags rookies, HOFers,
   stars, and error cards against the seeded 1976–89 checklist.
7. `npm run report` — prints everything worth pulling, grouped by box and
   sequence number, plus any cards the vision pass flagged for review.
8. Move the uploaded photos out of the inbox folder before the next batch.

The checklist lives in `src/db/seeds/checklist-1976-1989.sql` — edit it (add
players, fix numbers) and re-run `npm run db:seed`, then `npm run checklist:match`
to pick up new matches on already-scanned cards.

Still to build later: the Google Sheets export (nicer review surface than the
console report) and the optional condition-proxy scoring pass.
