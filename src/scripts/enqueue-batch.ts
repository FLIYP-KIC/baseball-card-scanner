// Bridges upload and identification (BUILD_PLAN Step 4): scans R2 for uploaded
// front/back pairs not yet in the cards table, inserts a placeholder row per
// pair, and triggers the identify-card task for each with presigned URLs
// (the bucket stays private; the Anthropic API fetches via the signed links).
//
// Re-run semantics:
//   - Pairs already in cards are skipped.
//   - A pair previously flagged for a missing back is healed (back key saved,
//     identification triggered) once the back image appears in R2.
//   - If triggering fails partway, the failed chunks' freshly inserted rows
//     are deleted so a re-run retries them cleanly.
//   - If the script is killed mid-run (Ctrl+C / sleep), placeholder rows may
//     strand as status='pending' with no identification. Once the Trigger.dev
//     dashboard shows nothing queued or running, clean them with:
//       delete from cards where status = 'pending' and player is null;
//     then re-run this script.
//
// Presigned URLs live only in task payloads and expire after PRESIGN_EXPIRY —
// replay failed runs from the dashboard within that window; the cards table
// stores the durable R2 keys.
//
// Run with the trigger dev server up (npm run trigger:dev) so dev runs execute.
// Usage: npm run enqueue            (scan every box)
//        npm run enqueue -- 01      (scan only box01/)
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { tasks } from "@trigger.dev/sdk/v3";
import type { identifyCard } from "../tasks/identify-card.js";

const PRESIGN_EXPIRY_SECONDS = 24 * 60 * 60; // outlives the queue for any one-box batch
const TRIGGER_BATCH_CHUNK = 100;
const CARD_KEY_PATTERN = /^box(\d+)\/(\d+)_(front|back)\.jpg$/;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
  }
  return value;
}

function createR2Client(): S3Client {
  return new S3Client({
    region: "auto",
    endpoint: `https://${requireEnv("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
      secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY"),
    },
    // AWS SDK >= 3.729 sends CRC32 checksum headers by default, which R2 rejects.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

interface R2Pair {
  boxNumber: string;
  seq: string;
  frontKey: string | null;
  backKey: string | null;
}

type IdentifyPayload = { cardId: number; frontUrl: string; backUrl: string };
type Sql = NeonQueryFunction<false, false>;

async function listR2Pairs(
  r2: S3Client,
  bucket: string,
  boxNumber?: string,
): Promise<R2Pair[]> {
  const pairsByCard = new Map<string, R2Pair>();
  let continuationToken: string | undefined;
  do {
    const page = await r2.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: boxNumber ? `box${boxNumber}/` : undefined,
        ContinuationToken: continuationToken,
      }),
    );
    for (const object of page.Contents ?? []) {
      const match = object.Key?.match(CARD_KEY_PATTERN);
      if (!match || !object.Key) continue;
      const [, box, seq, side] = match;
      const cardKey = `${box}/${seq}`;
      const previous = pairsByCard.get(cardKey) ?? {
        boxNumber: box,
        seq,
        frontKey: null,
        backKey: null,
      };
      pairsByCard.set(
        cardKey,
        side === "front"
          ? { ...previous, frontKey: object.Key }
          : { ...previous, backKey: object.Key },
      );
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);

  return [...pairsByCard.values()].sort(
    (a, b) => a.boxNumber.localeCompare(b.boxNumber) || Number(a.seq) - Number(b.seq),
  );
}

async function getOrCreateBoxId(sql: Sql, boxNumber: string): Promise<number> {
  const existing = await sql`select id from boxes where box_number = ${boxNumber} limit 1`;
  if (existing.length > 0) return (existing[0] as { id: number }).id;
  const inserted = await sql`insert into boxes (box_number) values (${boxNumber}) returning id`;
  return (inserted[0] as { id: number }).id;
}

async function presignPair(
  r2: S3Client,
  bucket: string,
  frontKey: string,
  backKey: string,
): Promise<{ frontUrl: string; backUrl: string }> {
  const frontUrl = await getSignedUrl(r2, new GetObjectCommand({ Bucket: bucket, Key: frontKey }), {
    expiresIn: PRESIGN_EXPIRY_SECONDS,
  });
  const backUrl = await getSignedUrl(r2, new GetObjectCommand({ Bucket: bucket, Key: backKey }), {
    expiresIn: PRESIGN_EXPIRY_SECONDS,
  });
  return { frontUrl, backUrl };
}

async function triggerChunk(payloads: IdentifyPayload[]): Promise<void> {
  await tasks.batchTrigger<typeof identifyCard>(
    "identify-card",
    payloads.map((payload) => ({ payload })),
  );
}

async function main() {
  const boxArg = process.argv[2];
  if (boxArg !== undefined && !/^\d{2,}$/.test(boxArg)) {
    console.error(`boxNumber should be at least two digits, zero-padded (e.g. 01), got: ${boxArg}`);
    process.exit(1);
  }
  requireEnv("TRIGGER_SECRET_KEY"); // read by the trigger SDK; fail fast if absent

  const r2 = createR2Client();
  const bucket = requireEnv("R2_BUCKET");
  const sql = neon(requireEnv("NEON_DATABASE_URL"));

  const pairs = await listR2Pairs(r2, bucket, boxArg);
  if (pairs.length === 0) {
    console.log(boxArg ? `No card images found under box${boxArg}/ in R2.` : "No card images found in R2.");
    return;
  }

  const existingRows = await sql`
    select id, image_front_url, image_back_url from cards where image_front_url is not null
  `;
  const existingByFront = new Map(
    existingRows.map((row) => {
      const record = row as { id: number; image_front_url: string; image_back_url: string | null };
      return [record.image_front_url, { id: record.id, hasBack: record.image_back_url !== null }];
    }),
  );

  const boxIds = new Map<string, number>();
  let skippedExisting = 0;
  let flaggedIncomplete = 0;

  // Pass 1 — heal previously incomplete pairs whose back has since appeared.
  // Triggered before any new inserts so a trigger failure aborts cleanly.
  const healedPayloads: IdentifyPayload[] = [];
  for (const pair of pairs) {
    if (!pair.frontKey || !pair.backKey) continue;
    const existing = existingByFront.get(pair.frontKey);
    if (!existing || existing.hasBack) continue;
    await sql`
      update cards set image_back_url = ${pair.backKey}, status = 'pending'
      where id = ${existing.id}
    `;
    const urls = await presignPair(r2, bucket, pair.frontKey, pair.backKey);
    healedPayloads.push({ cardId: existing.id, ...urls });
    console.log(`  card ${existing.id}: box${pair.boxNumber}/${pair.seq} — back image arrived, sent for identification`);
  }
  for (let i = 0; i < healedPayloads.length; i += TRIGGER_BATCH_CHUNK) {
    await triggerChunk(healedPayloads.slice(i, i + TRIGGER_BATCH_CHUNK));
  }

  // Pass 2 — insert and trigger new pairs.
  const newPayloads: IdentifyPayload[] = [];
  for (const pair of pairs) {
    if (!pair.frontKey) {
      console.warn(`⚠ box${pair.boxNumber}/${pair.seq} has a back but no front in R2 — skipping (reshoot or check the upload).`);
      continue;
    }
    if (existingByFront.has(pair.frontKey)) {
      skippedExisting += 1;
      continue;
    }

    let boxId = boxIds.get(pair.boxNumber);
    if (boxId === undefined) {
      boxId = await getOrCreateBoxId(sql, pair.boxNumber);
      boxIds.set(pair.boxNumber, boxId);
    }

    if (!pair.backKey) {
      // No back image: record the card so it's visible in review, but don't
      // identify it — the plan's ID step wants both sides. A later run heals
      // it automatically once the back appears in R2.
      await sql`
        insert into cards (box_id, image_front_url, status)
        values (${boxId}, ${pair.frontKey}, 'flagged')
      `;
      flaggedIncomplete += 1;
      console.warn(`⚠ box${pair.boxNumber}/${pair.seq} has no back image — row inserted as 'flagged', not sent for identification.`);
      continue;
    }

    const inserted = await sql`
      insert into cards (box_id, image_front_url, image_back_url)
      values (${boxId}, ${pair.frontKey}, ${pair.backKey})
      returning id
    `;
    const cardId = (inserted[0] as { id: number }).id;
    const urls = await presignPair(r2, bucket, pair.frontKey, pair.backKey);
    newPayloads.push({ cardId, ...urls });
    console.log(`  card ${cardId}: box${pair.boxNumber}/${pair.seq}`);
  }

  for (let i = 0; i < newPayloads.length; i += TRIGGER_BATCH_CHUNK) {
    const chunk = newPayloads.slice(i, i + TRIGGER_BATCH_CHUNK);
    try {
      await triggerChunk(chunk);
    } catch (err) {
      // Roll back this and every untriggered chunk's placeholder rows so a
      // re-run retries them instead of silently skipping stranded rows.
      const failedIds = newPayloads.slice(i).map((payload) => payload.cardId);
      for (const id of failedIds) {
        await sql`delete from cards where id = ${id}`;
      }
      throw new Error(
        `Triggering failed after ${i} of ${newPayloads.length} new card(s) — rolled back ${failedIds.length} untriggered row(s); safe to re-run. ` +
          `Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  console.log(
    `\nFound ${pairs.length} card(s) in R2 — triggered ${newPayloads.length} new identification run(s)` +
      `${healedPayloads.length > 0 ? `, healed and triggered ${healedPayloads.length} previously incomplete` : ""}, ` +
      `skipped ${skippedExisting} already enqueued, flagged ${flaggedIncomplete} with no back image.`,
  );
  if (newPayloads.length > 0 || healedPayloads.length > 0) {
    console.log("Watch progress in the Trigger.dev dashboard (dev runs execute while `npm run trigger:dev` is connected).");
  }
}

main().catch((err) => {
  console.error("Enqueue failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
