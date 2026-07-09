# Card valuation pipeline — build plan

Stack: Cloudflare R2 (blob storage) · Neon (Postgres) · Trigger.dev (orchestration) · Anthropic API (vision) · TypeScript · GitHub (code only) · Google Sheets (review) · SportsCardsPro (deferred, Phase 2)

---

## Phase 1 — Free triage (build and run now)

Goal: identify every card, flag the ones worth researching, and get a reviewable shortlist — without spending a dollar on pricing APIs.

### Step 1 — Repo & environment

```
card-pipeline/
  src/
    tasks/
      identify-card.ts
      score-condition.ts
    scripts/
      upload-photos.ts
      enqueue-batch.ts
      checklist-match.sql
      export-to-sheet.ts
    db/
      schema.sql
  trigger.config.ts
  .env
  .gitignore
```

`.gitignore` must exclude any local image cache — images live in R2, never in git.

Dependencies: `@trigger.dev/sdk`, `@anthropic-ai/sdk`, `@aws-sdk/client-s3` (R2 is S3-compatible), `@neondatabase/serverless`, `googleapis` (for the Sheets export in Step 7).

`.env` needs: `ANTHROPIC_API_KEY`, `TRIGGER_SECRET_KEY`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `NEON_DATABASE_URL`, `GOOGLE_SHEETS_CREDENTIALS`.

### Step 2 — Cloudflare R2 setup

Create one bucket (e.g. `card-photos`). Naming convention keeps front/back paired and box-grouped:

```
box01/0001_front.jpg
box01/0001_back.jpg
box01/0002_front.jpg
```

`scripts/upload-photos.ts` — watches a local folder (phone auto-uploads or a synced folder), pairs raw phone photos into front/back card pairs, converts HEIC to JPEG, and uploads to R2 under the correct keys.

**Pairing logic** — phone filenames (`IMG_2847.jpg`) carry no card/side information, so pairing depends on capture discipline: shoot front, then back, immediately, for every card, no skipped backs or leftover retries. The script then pairs by:

1. EXIF `DateTimeOriginal` (most reliable — survives most transfers, reconstructs true capture order even if filenames get shuffled)
2. Filename numeric sequence as a fallback if EXIF is missing/stripped

```ts
import exifr from "exifr";
import sharp from "sharp"; // also handles HEIC -> JPEG conversion
import fs from "fs";
import path from "path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

async function getCaptureTime(filePath: string): Promise<Date> {
  try {
    const exif = await exifr.parse(filePath, ["DateTimeOriginal"]);
    if (exif?.DateTimeOriginal) return new Date(exif.DateTimeOriginal);
  } catch {}
  return fs.statSync(filePath).mtime; // fallback
}

export async function pairAndUpload(folder: string, boxNumber: string, startSeq: number) {
  const files = fs.readdirSync(folder).filter(f => /\.(jpe?g|heic|png)$/i.test(f));
  const withTimes = await Promise.all(
    files.map(async f => ({ file: f, time: await getCaptureTime(path.join(folder, f)) }))
  );
  withTimes.sort((a, b) => a.time.getTime() - b.time.getTime());

  const pairs = [];
  for (let i = 0; i < withTimes.length; i += 2) {
    const seq = String(startSeq + i / 2).padStart(4, "0");
    const front = await toJpegBuffer(path.join(folder, withTimes[i].file));
    const back = withTimes[i + 1] ? await toJpegBuffer(path.join(folder, withTimes[i + 1].file)) : null;

    await r2.send(new PutObjectCommand({
      Bucket: process.env.R2_BUCKET!, Key: `box${boxNumber}/${seq}_front.jpg`,
      Body: front, ContentType: "image/jpeg",
    }));
    if (back) {
      await r2.send(new PutObjectCommand({
        Bucket: process.env.R2_BUCKET!, Key: `box${boxNumber}/${seq}_back.jpg`,
        Body: back, ContentType: "image/jpeg",
      }));
    }
    pairs.push({ seq, frontKey: `box${boxNumber}/${seq}_front.jpg`, backKey: back ? `box${boxNumber}/${seq}_back.jpg` : null });
  }
  return pairs;
}

async function toJpegBuffer(filePath: string): Promise<Buffer> {
  return sharp(filePath).jpeg({ quality: 90 }).toBuffer(); // converts HEIC -> JPEG too
}
```

Run as: process one box's photos per session, e.g. `pairAndUpload("./inbox/box01", "01", 1)`.

**Capture protocol — read before shooting:**

1. One box at a time — finish and upload one box before starting the next, so each batch has a clear box number.
2. Front, then back, immediately, no other photos in between for that card.
3. Bad shot? Delete it right away, before the next card — a leftover retake shifts every pairing after it.
4. Transfer via AirDrop, direct cable import (Photos/Image Capture), or a synced folder (iCloud Drive, Google Drive) — these preserve the EXIF timestamp the pairing script relies on. Avoid iMessage/WhatsApp/text, which typically strip it.
5. Test with 10-20 cards first — run the full round trip (upload → pair → identify → checklist match → export) before committing to all 8 boxes.

### Step 3 — Neon schema

```sql
create table boxes (
  id serial primary key,
  box_number text not null,
  notes text
);

create table cards (
  id serial primary key,
  box_id integer references boxes(id),
  image_front_url text,
  image_back_url text,
  player text,
  team text,
  year integer,
  brand text,
  set_name text,
  card_number text,
  confidence numeric,          -- 0-1, from vision ID
  condition_notes text,        -- free-text from vision
  condition_proxy text,        -- 'poor' | 'good' | 'near_mint' | 'gem_candidate'
  checklist_match boolean default false,
  checklist_category text,     -- 'rookie' | 'hof' | 'star' | 'error' | null
  pairing_flag boolean default false, -- true if front/back don't appear to match
  status text default 'pending', -- 'pending' | 'reviewed' | 'flagged'
  created_at timestamp default now()
);

create table checklist (
  id serial primary key,
  player text,
  year integer,
  brand text,
  set_name text,
  card_number text,
  category text,   -- 'rookie' | 'hof' | 'star' | 'error'
  notes text
);

-- Populated in Phase 2 once SportsCardsPro is subscribed
create table valuations (
  id serial primary key,
  card_id integer references cards(id),
  source text,
  raw_value numeric,
  psa9_value numeric,
  psa10_value numeric,
  spread_ratio numeric,
  queried_at timestamp default now()
);
```

The `checklist` table is seeded manually — this is where we build out the 1976–1989 key rookies/HOF/error list. I can draft a starter version whenever you're ready.

### Step 4 — Card identification (Trigger.dev + Anthropic API)

This is the "reading the card" step.

```ts
// src/tasks/identify-card.ts
import { task } from "@trigger.dev/sdk/v3";
import Anthropic from "@anthropic-ai/sdk";
import { neon } from "@neondatabase/serverless";

const anthropic = new Anthropic();
const sql = neon(process.env.NEON_DATABASE_URL!);

export const identifyCard = task({
  id: "identify-card",
  run: async (payload: { cardId: number; frontUrl: string; backUrl: string }) => {
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 500,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "url", url: payload.frontUrl } },
          { type: "image", source: { type: "url", url: payload.backUrl } },
          {
            type: "text",
            text: `Identify this baseball card from the front and back images.
Also check whether the front and back plausibly belong to the same physical
card (matching set design, era, and manufacturer style) — sequential capture
pairing can slip if a shot was fumbled, so flag anything that looks mismatched.
Return ONLY valid JSON, no other text:
{"player": string, "team": string, "year": number, "brand": string,
 "set_name": string, "card_number": string, "confidence": number (0-1),
 "condition_notes": string, "pairing_flag": boolean}`,
          },
        ],
      }],
    });

    const text = response.content.find(c => c.type === "text")?.text ?? "{}";
    const parsed = JSON.parse(text);

    await sql`
      update cards set
        player = ${parsed.player}, team = ${parsed.team}, year = ${parsed.year},
        brand = ${parsed.brand}, set_name = ${parsed.set_name},
        card_number = ${parsed.card_number}, confidence = ${parsed.confidence},
        condition_notes = ${parsed.condition_notes}, pairing_flag = ${parsed.pairing_flag},
        status = ${(parsed.confidence < 0.85 || parsed.pairing_flag) ? "flagged" : "pending"}
      where id = ${payload.cardId}
    `;
  },
});
```

`scripts/enqueue-batch.ts` — scans R2 for uploaded pairs not yet in `cards`, inserts a placeholder row per pair, and triggers `identifyCard` for each. Run this manually after every photo batch — no need for R2 event webhooks at this volume.

### Step 5 — Checklist matching

Cheap SQL lookup, no AI call:

```sql
update cards c
set checklist_match = true, checklist_category = ck.category
from checklist ck
where c.player = ck.player and c.year = ck.year and c.brand = ck.brand
  and c.checklist_match = false;
```

### Step 6 — Condition proxy scoring

Either folded into Step 4's same vision call (cheapest) or a separate `score-condition.ts` task if you want a second, more detailed pass on flagged/checklist-matched cards only — asking Claude specifically about centering, corner wear, edge wear, and surface issues, output as `condition_proxy`.

### Step 7 — Review export to Google Sheets

`scripts/export-to-sheet.ts` — pulls all cards (or just `checklist_match = true` ones) from Neon and writes/updates rows in a Sheet via the Sheets API. Run manually after each batch, or wrap it as a scheduled Trigger.dev task if you want it automatic.

**End of Phase 1:** you review the Sheet, correct any misidentified cards, and end up with a confirmed shortlist of cards worth pricing.

---

## Phase 2 — Paid valuation (deferred until the shortlist exists)

### Step 8 — SportsCardsPro integration

`scripts/fetch-pricing.ts` — for the shortlist: query the SportsCardsPro API or download the per-set CSV (more efficient for bulk/lot pricing), pull raw + PSA9/PSA10 (or CGC/BGS equivalent) values, compute `spread_ratio`, write to `valuations`.

### Step 9 — Grading decision engine

`scripts/grading-recommendation.ts` — applies the four-gate framework from before (raw value floor → spread ratio → condition proxy → expected value vs. current grading fees) to each shortlisted card, writes a `submit_for_grading: true/false` recommendation back to Neon and the Sheet.

### Step 10 — Final export

Full valued inventory export, summary totals by box/set, and the final grading-candidate list.

---

## What's NOT being built

- No real PSA/BGS/CGC grade prediction — `estimated_grade` is the vision pass's best-effort 1-10 photographic estimate (added later, see migration 0003), never a substitute for an actual professional grading submission. `condition_proxy` is derived from it as a coarser triage bucket.
- No eBay scraping — SportsCardsPro is the pricing source of record.
- No scheduling/cron — this runs in manual batches, triggered by you after each photo session.
