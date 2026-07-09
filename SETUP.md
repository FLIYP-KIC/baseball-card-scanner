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
4. Apply the schema: `npm run db:migrate` (creates `boxes`, `cards`, `checklist`, `valuations`). Safe to re-run any time — it tracks what's already applied and skips it.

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

## 5. Google Sheets (for `npm run export`)

One-time setup, ~10 minutes, so the review export can mirror the library into a
live sheet:

1. [console.cloud.google.com](https://console.cloud.google.com) → create a project.
2. APIs & Services → Library → enable **Google Sheets API**.
3. APIs & Services → Credentials → Create credentials → **Service account** → create.
4. On the service account → Keys → Add key → **Create new key** → JSON → download it.
5. **Move the downloaded file somewhere outside this repo** (e.g. `~/secrets/` or
   your home directory) — it's a real credential, and a stray copy inside the
   project folder is one `git add -A` away from getting committed. Put its
   full path in `GOOGLE_SHEETS_CREDENTIALS` (or paste the JSON inline instead —
   both work).
6. Create a spreadsheet in Google Sheets. Copy its ID from the URL
   (`docs.google.com/spreadsheets/d/`**`<THIS>`**`/edit`) into `GOOGLE_SHEET_ID`.
7. **Share the spreadsheet** with the service account's `client_email` (from the
   JSON) as **Editor** — without this you get a 403.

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
   - **One phone (e.g. Box 1):** a flat folder of photos. Sideways shots are
     auto-rotated to portrait.
   - **Multiple phones (e.g. Box 2):** put each phone's photos in its own
     **subfolder** (one per person) under the box folder. Each subfolder is
     paired independently — pairing never crosses phones — and sequence numbers
     run continuously across them alphabetically. (A flat folder that mixes
     devices is rejected, because one global timestamp order would scramble
     pairs.)
3. **Preview first:** `npm run upload -- --dry-run "<folder>" <boxNumber> 1` —
   prints the full front/back mapping (per subfolder) and every warning, with no
   upload and no R2 needed. Eyeball it, then re-run without `--dry-run`:
   `npm run upload -- "<folder>" <boxNumber> 1` — e.g.
   `npm run upload -- "~/Documents/Images/Baseball Cards/Box 2" 02 1`.
   Do **not** drag photos into the R2 dashboard — that skips pairing, naming,
   rotation, and resize.
4. In a second terminal: `npm run trigger:dev` (leave it running).
5. `npm run enqueue -- <boxNumber>` — inserts card rows and queues
   identification (player, value estimate, PSA-style grade estimate,
   front/back pairing check).
6. When the batch finishes: `npm run checklist:match` — flags rookies, HOFers,
   stars, and error cards against the seeded 1976–89 checklist (fuzzy-matches
   OCR misspellings and surfaces near-misses to verify).
7. `npm run report` — everything worth pulling, grouped by box and sequence:
   checklist hits, cards estimated at **$5+ raw**, checklist hits below $5 (your
   call), a skim list of unmatched names, duplicates, and vision-flagged cards.
8. `npm run export` — mirrors the whole library into your Google Sheet
   (Library / Set Aside / Flagged tabs). Re-run anytime; it fully replaces them.
9. Move the uploaded photos out of the inbox folder before the next batch.

The checklist lives in `src/db/seeds/checklist-1976-1989.sql` — edit it (add
players, fix numbers) and re-run `npm run db:seed`, then `npm run checklist:match`
to pick up new matches on already-scanned cards.

Deferred to Phase 2 (once you have a reviewed shortlist): real pricing via
SportsCardsPro and the grading-decision engine. Both `estimated_value` and
`estimated_grade` from the vision pass are rough triage ballparks from a
phone photo — **neither** is an appraisal or an actual PSA grade. A photo
can't show what magnification and raking light would; treat a high grade
estimate as "worth a closer look before submitting," not as a prediction
you can bank on.
