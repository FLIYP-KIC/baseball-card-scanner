// Pairs raw phone photos into front/back card pairs and uploads them to R2
// under box/sequence keys (BUILD_PLAN Step 2).
//
// Pairing depends on capture discipline: front, then back, immediately, for
// every card. Ordering preference, per the build plan:
//   1. EXIF DateTimeOriginal (survives proper transfers, reconstructs capture order)
//   2. Filename numeric sequence, if any EXIF is missing/stripped
//   3. File modified time (last resort — verify the printed pairing manually)
//
// The inbox folder must contain ONLY photos not yet uploaded — the script
// processes everything it finds. After a successful run, move or delete the
// photos before adding the next batch; a pre-flight check against R2 aborts
// if a run would overwrite existing sequence numbers.
//
// Usage: npm run upload -- ./inbox/box01 01 1
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import exifr from "exifr";
import sharp from "sharp";
import { ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSION = /\.(jpe?g|hei[cf]|png)$/i;
const HEIC_EXTENSION = /\.hei[cf]$/i;
const JPEG_QUALITY = 90;
const SEQ_PAD_WIDTH = 4;
const SIPS_TIMEOUT_MS = 30_000;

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

interface PhotoEntry {
  file: string;
  exifTime: Date | null;
  nameSeq: number | null;
  mtime: Date;
}

export interface CardPair {
  seq: string;
  frontKey: string;
  backKey: string | null;
}

async function readPhotoEntry(folder: string, file: string): Promise<PhotoEntry> {
  const fullPath = path.join(folder, file);
  let exifTime: Date | null = null;
  try {
    const exif = await exifr.parse(fullPath, ["DateTimeOriginal"]);
    if (exif?.DateTimeOriginal) {
      const parsed = new Date(exif.DateTimeOriginal);
      // A corrupt-but-present timestamp must count as missing, or NaN
      // comparisons would silently scramble the sort order.
      if (!Number.isNaN(parsed.getTime())) exifTime = parsed;
    }
  } catch {
    // Unreadable/absent EXIF — fall through to filename/mtime ordering.
  }
  // Longest numeric run in the filename (first wins ties): IMG_2847.jpg -> 2847,
  // and Finder dedupe names like "IMG_2847 2.jpg" still yield 2847, not 2.
  const numericRuns = file.match(/\d+/g);
  const nameSeq = numericRuns
    ? Number(numericRuns.reduce((best, run) => (run.length > best.length ? run : best)))
    : null;
  return { file, exifTime, nameSeq, mtime: fs.statSync(fullPath).mtime };
}

function orderForPairing(entries: PhotoEntry[]): { ordered: PhotoEntry[]; method: string } {
  const missingExif = entries.filter((entry) => entry.exifTime === null);

  if (missingExif.length === 0) {
    const ordered = [...entries].sort(
      (a, b) =>
        a.exifTime!.getTime() - b.exifTime!.getTime() ||
        (a.nameSeq ?? 0) - (b.nameSeq ?? 0) ||
        a.file.localeCompare(b.file),
    );
    return { ordered, method: "EXIF DateTimeOriginal" };
  }

  // Mixing sort keys would scramble pairing, so the fallback applies to the whole batch.
  if (entries.every((entry) => entry.nameSeq !== null)) {
    const examples = missingExif.slice(0, 3).map((entry) => entry.file).join(", ");
    console.warn(
      `⚠ ${missingExif.length}/${entries.length} photos missing EXIF DateTimeOriginal (${examples}${missingExif.length > 3 ? ", …" : ""}) — ordering the whole batch by filename numeric sequence instead.`,
    );
    const ordered = [...entries].sort(
      (a, b) => a.nameSeq! - b.nameSeq! || a.file.localeCompare(b.file),
    );
    return { ordered, method: "filename numeric sequence" };
  }

  console.warn(
    "⚠ Some photos lack both EXIF timestamps and filename numbers — falling back to file modified time. VERIFY the printed pairing carefully before enqueueing.",
  );
  const ordered = [...entries].sort(
    (a, b) => a.mtime.getTime() - b.mtime.getTime() || a.file.localeCompare(b.file),
  );
  return { ordered, method: "file modified time (least reliable)" };
}

const padSeq = (n: number): string => String(n).padStart(SEQ_PAD_WIDTH, "0");

// Highest NNNN already present under boxNN/ in R2, or null if the box is empty.
async function findExistingMaxSeq(
  r2: S3Client,
  bucket: string,
  boxNumber: string,
): Promise<number | null> {
  let maxSeq: number | null = null;
  let continuationToken: string | undefined;
  do {
    const page = await r2.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `box${boxNumber}/`,
        ContinuationToken: continuationToken,
      }),
    );
    for (const object of page.Contents ?? []) {
      const match = object.Key?.match(/\/(\d+)_(?:front|back)\.jpg$/);
      if (match) maxSeq = Math.max(maxSeq ?? 0, Number(match[1]));
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return maxSeq;
}

// .rotate() with no args bakes the EXIF orientation into the pixels — without
// it, portrait phone shots upload sideways and quietly wreck identification.
export async function toJpegBuffer(filePath: string): Promise<Buffer> {
  if (HEIC_EXTENSION.test(filePath)) return heicToJpegBuffer(filePath);
  try {
    return await sharp(filePath).rotate().jpeg({ quality: JPEG_QUALITY }).toBuffer();
  } catch (err) {
    throw new Error(
      `Failed to convert ${path.basename(filePath)} to JPEG: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Prebuilt sharp binaries cannot decode iPhone HEIC (HEVC patent licensing),
// so decode with macOS's built-in `sips` to a lossless TIFF, then encode the
// JPEG with sharp so every upload goes through the same final encoder.
async function heicToJpegBuffer(filePath: string): Promise<Buffer> {
  if (process.platform !== "darwin") {
    throw new Error(
      `Cannot convert ${path.basename(filePath)} — HEIC decoding relies on macOS's sips. On other platforms, shoot JPEG or convert before uploading.`,
    );
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-heic-"));
  const tempTiff = path.join(tempDir, "frame.tiff");
  try {
    await execFileAsync("sips", ["-s", "format", "tiff", filePath, "--out", tempTiff], {
      timeout: SIPS_TIMEOUT_MS,
    });
    return await sharp(tempTiff).rotate().jpeg({ quality: JPEG_QUALITY }).toBuffer();
  } catch (err) {
    throw new Error(
      `HEIC conversion failed for ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function pairAndUpload(
  folder: string,
  boxNumber: string,
  startSeq: number,
): Promise<CardPair[]> {
  const r2 = createR2Client();
  const bucket = requireEnv("R2_BUCKET");

  const files = fs.readdirSync(folder).filter((file) => IMAGE_EXTENSION.test(file));
  if (files.length === 0) {
    throw new Error(`No image files (.jpg/.jpeg/.heic/.png) found in ${folder}`);
  }

  const entries = await Promise.all(files.map((file) => readPhotoEntry(folder, file)));
  const { ordered, method } = orderForPairing(entries);

  console.log(`Found ${ordered.length} photos in ${folder}, ordered by ${method}.`);
  if (ordered.length % 2 !== 0) {
    console.warn(
      "⚠ Odd number of photos — the last card will be uploaded with no back image. If that's not expected, a retake/skip may have shifted every pairing after it. Check the mapping below.",
    );
  }

  // Pre-flight: refuse to overwrite sequence numbers already uploaded for this box.
  const pairCount = Math.ceil(ordered.length / 2);
  const endSeq = startSeq + pairCount - 1;
  const existingMaxSeq = await findExistingMaxSeq(r2, bucket, boxNumber);
  if (existingMaxSeq !== null && startSeq <= existingMaxSeq) {
    throw new Error(
      `box${boxNumber}/ already has cards up to sequence ${padSeq(existingMaxSeq)} in R2 — this run (startSeq ${startSeq}) would overwrite existing keys. ` +
        `If this is a re-run of the same photos, nothing to do. To add NEW cards: move already-uploaded photos out of ${folder}, then re-run with startSeq ${existingMaxSeq + 1}.`,
    );
  }
  if (existingMaxSeq !== null && startSeq > existingMaxSeq + 1) {
    console.warn(
      `⚠ box${boxNumber}/ tops out at sequence ${padSeq(existingMaxSeq)} but startSeq is ${startSeq} — sequence numbers will have a gap.`,
    );
  }
  console.log(`Uploading ${pairCount} pair(s) as ${padSeq(startSeq)}–${padSeq(endSeq)} to box${boxNumber}/ …`);

  const pairs: CardPair[] = [];
  for (let i = 0; i < ordered.length; i += 2) {
    const seq = padSeq(startSeq + i / 2);
    const frontEntry = ordered[i];
    const backEntry = ordered[i + 1] ?? null;
    const frontKey = `box${boxNumber}/${seq}_front.jpg`;
    const backKey = backEntry ? `box${boxNumber}/${seq}_back.jpg` : null;

    const front = await toJpegBuffer(path.join(folder, frontEntry.file));
    await r2.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: frontKey,
        Body: front,
        ContentType: "image/jpeg",
      }),
    );

    if (backEntry && backKey) {
      const back = await toJpegBuffer(path.join(folder, backEntry.file));
      await r2.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: backKey,
          Body: back,
          ContentType: "image/jpeg",
        }),
      );
    }

    console.log(`  ${seq}: front=${frontEntry.file}  back=${backEntry?.file ?? "— (none)"}`);
    pairs.push({ seq, frontKey, backKey });
  }
  return pairs;
}

function printUsageAndExit(): never {
  console.error("Usage: npm run upload -- <folder> <boxNumber> [startSeq]");
  console.error("  e.g. npm run upload -- ./inbox/box01 01 1");
  process.exit(1);
}

async function main() {
  const [folder, boxNumber, startSeqArg] = process.argv.slice(2);
  if (!folder || !boxNumber) printUsageAndExit();
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    console.error(`Not a directory: ${folder}`);
    process.exit(1);
  }
  if (!/^\d{2,}$/.test(boxNumber)) {
    console.error(
      `boxNumber should be at least two digits, zero-padded (e.g. 01), got: ${boxNumber}`,
    );
    process.exit(1);
  }
  const startSeq = startSeqArg ? Number(startSeqArg) : 1;
  if (!Number.isInteger(startSeq) || startSeq < 1) {
    console.error(`startSeq must be a positive integer, got: ${startSeqArg}`);
    process.exit(1);
  }

  const pairs = await pairAndUpload(folder, boxNumber, startSeq);
  console.log(
    `\nUploaded ${pairs.length} card pair(s) to box${boxNumber}/ in R2.` +
      `\nBefore the next batch: move these photos out of ${folder} (the script re-processes everything it finds), then resume with startSeq ${startSeq + pairs.length}.`,
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error("Upload failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
