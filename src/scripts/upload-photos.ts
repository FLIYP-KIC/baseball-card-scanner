// Pairs raw phone photos into front/back card pairs and uploads them to R2
// under box/sequence keys (BUILD_PLAN Step 2).
//
// Pairing depends on capture discipline: front, then back, immediately, for
// every card. Ordering preference, per the build plan:
//   1. EXIF DateTimeOriginal (survives proper transfers, reconstructs capture order)
//   2. Filename numeric sequence, if any EXIF is missing/stripped
//   3. File modified time (last resort — verify the printed pairing manually)
//
// Two folder layouts are supported:
//   - Flat: <folder> contains photos directly (single camera expected). If
//     EXIF Make/Model reveals more than one device among the photos, the run
//     aborts — pairing mixed devices by one global timestamp order scrambles
//     front/back pairs.
//   - Multi-stream: <folder> has NO loose photos but has subfolders (e.g. one
//     per person/phone), each shot front-then-back independently. Every
//     subfolder is ordered and paired on its own; sequence numbers run
//     continuously across subfolders in alphabetical order, and a pair never
//     spans two subfolders. A folder with BOTH loose photos and image-bearing
//     subfolders is rejected as an ambiguous layout.
//
// Baseball cards are portrait (2.5x3.5). After EXIF orientation is applied,
// any photo still landscape gets an extra 90° rotation to land portrait —
// some phones auto-rotate and save sideways even after EXIF correction.
//
// The inbox folder must contain ONLY photos not yet uploaded — the script
// processes everything it finds. After a successful run, move or delete the
// photos before adding the next batch; a pre-flight check against R2 aborts
// if a run would overwrite existing sequence numbers.
//
// Usage: npm run upload -- ./inbox/box01 01 1
//        npm run upload -- --dry-run ./inbox/box02 02 1   (preview only, no upload, no R2 needed)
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
const DRY_RUN_FLAG = "--dry-run";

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

export interface PhotoEntry {
  file: string;
  dir: string;
  exifTime: Date | null;
  make: string | null;
  model: string | null;
  nameSeq: number | null;
  mtime: Date;
}

export interface CardPair {
  seq: string;
  frontKey: string;
  backKey: string | null;
}

export interface StreamInput {
  /** Subfolder name for multi-stream mode, or null for a flat single-stream folder. */
  label: string | null;
  entries: PhotoEntry[];
}

export interface StreamPairingResult {
  label: string | null;
  method: string;
  ordered: PhotoEntry[];
  warnings: string[];
}

export interface PlannedPair {
  seq: string;
  streamLabel: string | null;
  front: PhotoEntry;
  back: PhotoEntry | null;
}

export interface PairAndUploadOptions {
  /** Plan and print the mapping but skip R2 entirely — no client, no pre-flight check, no uploads. */
  dryRun?: boolean;
}

const padSeq = (n: number): string => String(n).padStart(SEQ_PAD_WIDTH, "0");

function listImageFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((file) => IMAGE_EXTENSION.test(file));
}

async function readPhotoEntry(dir: string, file: string): Promise<PhotoEntry> {
  const fullPath = path.join(dir, file);
  let exifTime: Date | null = null;
  let make: string | null = null;
  let model: string | null = null;
  try {
    const exif = await exifr.parse(fullPath, ["DateTimeOriginal", "Make", "Model"]);
    if (exif?.DateTimeOriginal) {
      const parsed = new Date(exif.DateTimeOriginal);
      // A corrupt-but-present timestamp must count as missing, or NaN
      // comparisons would silently scramble the sort order.
      if (!Number.isNaN(parsed.getTime())) exifTime = parsed;
    }
    if (typeof exif?.Make === "string" && exif.Make.trim()) make = exif.Make.trim();
    if (typeof exif?.Model === "string" && exif.Model.trim()) model = exif.Model.trim();
  } catch {
    // Unreadable/absent EXIF — fall through to filename/mtime ordering; the
    // device-mixing check below simply skips entries with no make/model.
  }
  // Longest numeric run in the filename (first wins ties): IMG_2847.jpg -> 2847,
  // and Finder dedupe names like "IMG_2847 2.jpg" still yield 2847, not 2.
  const numericRuns = file.match(/\d+/g);
  const nameSeq = numericRuns
    ? Number(numericRuns.reduce((best, run) => (run.length > best.length ? run : best)))
    : null;
  return { file, dir, exifTime, make, model, nameSeq, mtime: fs.statSync(fullPath).mtime };
}

function orderForPairing(entries: PhotoEntry[]): {
  ordered: PhotoEntry[];
  method: string;
  warnings: string[];
} {
  const missingExif = entries.filter((entry) => entry.exifTime === null);
  const warnings: string[] = [];

  if (missingExif.length === 0) {
    const ordered = [...entries].sort(
      (a, b) =>
        a.exifTime!.getTime() - b.exifTime!.getTime() ||
        (a.nameSeq ?? 0) - (b.nameSeq ?? 0) ||
        a.file.localeCompare(b.file),
    );
    return { ordered, method: "EXIF DateTimeOriginal", warnings };
  }

  // Mixing sort keys would scramble pairing, so the fallback applies to the whole batch.
  if (entries.every((entry) => entry.nameSeq !== null)) {
    const examples = missingExif.slice(0, 3).map((entry) => entry.file).join(", ");
    warnings.push(
      `${missingExif.length}/${entries.length} photos missing EXIF DateTimeOriginal (${examples}${missingExif.length > 3 ? ", …" : ""}) — ordering the whole batch by filename numeric sequence instead.`,
    );
    const ordered = [...entries].sort(
      (a, b) => a.nameSeq! - b.nameSeq! || a.file.localeCompare(b.file),
    );
    return { ordered, method: "filename numeric sequence", warnings };
  }

  warnings.push(
    "Some photos lack both EXIF timestamps and filename numbers — falling back to file modified time. VERIFY the printed pairing carefully before enqueueing.",
  );
  const ordered = [...entries].sort(
    (a, b) => a.mtime.getTime() - b.mtime.getTime() || a.file.localeCompare(b.file),
  );
  return { ordered, method: "file modified time (least reliable)", warnings };
}

// Orders and pairs each stream independently, then assigns sequence numbers
// continuously across streams in the order given. Pure — no I/O, no console
// output — so it's unit-testable with synthetic entries. Pairing never
// crosses a stream boundary: an odd count in one stream produces a null back
// for that stream's last card only, never borrowing the next stream's front.
export function planStreams(
  streams: StreamInput[],
  startSeq: number,
): { streamResults: StreamPairingResult[]; pairs: PlannedPair[] } {
  const streamResults: StreamPairingResult[] = streams.map((stream) => {
    const { ordered, method, warnings } = orderForPairing(stream.entries);
    const streamWarnings = [...warnings];
    if (ordered.length % 2 !== 0) {
      streamWarnings.push(
        "Odd number of photos — the last card will be uploaded with no back image. If that's not expected, a retake/skip may have shifted every pairing after it. Check the mapping below.",
      );
    }
    return { label: stream.label, method, ordered, warnings: streamWarnings };
  });

  const pairs: PlannedPair[] = [];
  let seqCounter = startSeq;
  for (const stream of streamResults) {
    for (let i = 0; i < stream.ordered.length; i += 2) {
      pairs.push({
        seq: padSeq(seqCounter),
        streamLabel: stream.label,
        front: stream.ordered[i],
        back: stream.ordered[i + 1] ?? null,
      });
      seqCounter += 1;
    }
  }

  return { streamResults, pairs };
}

// Distinct (make, model) camera devices among entries that have at least one
// of the two tags populated. Entries with neither are skipped rather than
// treated as a mismatch — many re-saved/edited images lose EXIF entirely.
export function detectDistinctDevices(
  entries: Pick<PhotoEntry, "make" | "model">[],
): { make: string | null; model: string | null }[] {
  const devices = new Map<string, { make: string | null; model: string | null }>();
  for (const entry of entries) {
    if (entry.make === null && entry.model === null) continue;
    const key = `${entry.make ?? ""}|${entry.model ?? ""}`;
    if (!devices.has(key)) devices.set(key, { make: entry.make, model: entry.model });
  }
  return [...devices.values()];
}

// Each stream (the flat folder itself, or one multi-stream subfolder) is
// ordered by one global timestamp/filename sort internally, so mixing two
// phones' photos into it scrambles pairing the same way regardless of which
// case it is — every stream gets this check, not just a flat folder.
function assertSingleCameraDevice(entries: PhotoEntry[], context: string, isSubfolder: boolean): void {
  const devices = detectDistinctDevices(entries);
  if (devices.length <= 1) return;
  const names = devices
    .map((d) => [d.make, d.model].filter(Boolean).join(" ") || "unknown device")
    .join(", ");
  const guidance = isSubfolder
    ? `Each subfolder is expected to be one phone's photos — check whether a photo from a different device landed in ${context} by mistake.`
    : `Split this folder into one subfolder per phone (e.g. ${context}/person1/, ${context}/person2/) and re-run. Use ${DRY_RUN_FLAG} to preview the mapping before uploading.`;
  throw new Error(
    `${context} contains photos from ${devices.length} different camera devices (${names}) — pairing by a single global timestamp order would scramble front/back pairs across phones. ${guidance}`,
  );
}

interface StreamSource {
  label: string | null;
  dir: string;
}

// A folder is either a flat single stream (loose photos directly inside it)
// or a multi-stream folder (no loose photos, but subfolders that each hold
// photos — one per phone/person). The two layouts cannot mix.
function discoverStreamSources(folder: string): StreamSource[] {
  const dirents = fs.readdirSync(folder, { withFileTypes: true });
  const looseImages = dirents.filter((entry) => entry.isFile() && IMAGE_EXTENSION.test(entry.name));
  const subDirs = dirents.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
  const imageBearingSubDirs = subDirs.filter(
    (entry) => listImageFiles(path.join(folder, entry.name)).length > 0,
  );

  if (looseImages.length > 0 && imageBearingSubDirs.length > 0) {
    throw new Error(
      `${folder} has both loose image files (${looseImages.length}) and image-bearing subfolders ` +
        `(${imageBearingSubDirs.map((entry) => entry.name).join(", ")}) — ambiguous layout. ` +
        `Use ONE layout: put every photo directly in ${folder} (single stream), or move ALL photos into ` +
        `per-phone subfolders (multi-stream, e.g. ${folder}/person1/, ${folder}/person2/). Mixing both is not supported.`,
    );
  }

  if (looseImages.length > 0) {
    return [{ label: null, dir: folder }];
  }

  if (imageBearingSubDirs.length > 0) {
    return imageBearingSubDirs
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ label: name, dir: path.join(folder, name) }));
  }

  throw new Error(
    `No image files (.jpg/.jpeg/.heic/.png) found in ${folder} — checked both loose files directly in the folder and in subfolders.`,
  );
}

function summarizeStreamRanges(
  pairs: PlannedPair[],
): { label: string; startSeq: string; endSeq: string; count: number }[] {
  const ranges: { label: string; startSeq: string; endSeq: string; count: number }[] = [];
  for (const pair of pairs) {
    const label = pair.streamLabel ?? "";
    const last = ranges[ranges.length - 1];
    if (last && last.label === label) {
      last.endSeq = pair.seq;
      last.count += 1;
    } else {
      ranges.push({ label, startSeq: pair.seq, endSeq: pair.seq, count: 1 });
    }
  }
  return ranges;
}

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

// Effective (post-EXIF) dimensions from the RAW width/height sharp reports
// plus the raw EXIF orientation tag. Orientations 5-8 involve a 90° turn and
// swap width/height; 1-4 (and missing/undefined) do not. Pure and
// unit-testable without any image fixtures.
export function effectiveDimensionsAfterExif(
  rawWidth: number,
  rawHeight: number,
  orientation: number | undefined,
): { width: number; height: number } {
  const swapsDimensions = orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8;
  return swapsDimensions ? { width: rawHeight, height: rawWidth } : { width: rawWidth, height: rawHeight };
}

// Baseball cards are portrait (2.5x3.5) — anything still landscape after EXIF
// correction should be rotated an extra 90° to match. Square counts as "not
// landscape" (no rotation).
export function shouldRotateToPortrait(width: number, height: number): boolean {
  return width > height;
}

// Reads raw dimensions + EXIF orientation, bakes the EXIF orientation into
// the pixels via .rotate(), and — if the image is STILL landscape afterward
// (some phones auto-rotate and save sideways even post-EXIF-correction) —
// chains one further 90° rotation so it lands portrait. sharp explicitly
// allows a bare .rotate() (EXIF-driven) followed by one more .rotate(angle)
// in the same pipeline; only a *second* explicit angle would be ignored.
//
// NOTE: the direction of that extra 90° turn is ambiguous from dimensions
// alone (raw pixels give no clue whether the true "up" is left or right) —
// an occasional upside-down result is an acceptable trade-off. Vision copes
// with upside-down cards fine, and the pipeline's confidence flag catches
// real failures.
// (Return type inferred as Promise<Sharp> — the `sharp` default import can't
// be used as a type namespace under this project's NodeNext + esModuleInterop
// combination, so this avoids referencing `sharp.Sharp` directly.)
async function createOrientedPipeline(filePath: string) {
  const image = sharp(filePath);
  const metadata = await image.metadata();
  const { width, height } = effectiveDimensionsAfterExif(
    metadata.width,
    metadata.height,
    metadata.orientation,
  );
  let pipeline = image.rotate();
  if (shouldRotateToPortrait(width, height)) {
    pipeline = pipeline.rotate(90);
  }
  return pipeline;
}

export async function toJpegBuffer(filePath: string): Promise<Buffer> {
  if (HEIC_EXTENSION.test(filePath)) return heicToJpegBuffer(filePath);
  try {
    const pipeline = await createOrientedPipeline(filePath);
    return await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
  } catch (err) {
    throw new Error(
      `Failed to convert ${path.basename(filePath)} to JPEG: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Prebuilt sharp binaries cannot decode iPhone HEIC (HEVC patent licensing),
// so decode with macOS's built-in `sips` to a lossless TIFF, then encode the
// JPEG with sharp so every upload goes through the same final encoder (and
// the same landscape auto-rotate logic as the direct JPEG/PNG path).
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
    const pipeline = await createOrientedPipeline(tempTiff);
    return await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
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
  options: PairAndUploadOptions = {},
): Promise<CardPair[]> {
  const dryRun = options.dryRun ?? false;

  const sources = discoverStreamSources(folder);

  const streamInputs: StreamInput[] = [];
  for (const source of sources) {
    const files = listImageFiles(source.dir);
    const entries = await Promise.all(files.map((file) => readPhotoEntry(source.dir, file)));
    assertSingleCameraDevice(entries, source.label === null ? folder : source.dir, source.label !== null);
    streamInputs.push({ label: source.label, entries });
  }

  const { streamResults, pairs: plannedPairs } = planStreams(streamInputs, startSeq);

  for (const stream of streamResults) {
    const prefix = stream.label ? `[${stream.label}] ` : "";
    const location = stream.label ? "" : ` in ${folder}`;
    console.log(`${prefix}Found ${stream.ordered.length} photos${location}, ordered by ${stream.method}.`);
    for (const warning of stream.warnings) {
      console.warn(`⚠ ${prefix}${warning}`);
    }
  }

  if (streamResults.length > 1) {
    console.log("\nSequence ranges by subfolder:");
    for (const range of summarizeStreamRanges(plannedPairs)) {
      console.log(
        `  [${range.label}] ${range.startSeq}–${range.endSeq} (${range.count} pair${range.count === 1 ? "" : "s"})`,
      );
    }
  }

  console.log("\nPlanned mapping:");
  for (const pair of plannedPairs) {
    const prefix = pair.streamLabel ? `[${pair.streamLabel}] ` : "";
    console.log(`  ${prefix}${pair.seq}: front=${pair.front.file}  back=${pair.back?.file ?? "— (none)"}`);
  }

  if (dryRun) {
    console.log("\n" + "=".repeat(72));
    console.log(
      "DRY RUN — nothing uploaded; R2 collision check skipped. Re-run without --dry-run to upload.",
    );
    console.log("=".repeat(72));
    return plannedPairs.map((pair) => ({
      seq: pair.seq,
      frontKey: `box${boxNumber}/${pair.seq}_front.jpg`,
      backKey: pair.back ? `box${boxNumber}/${pair.seq}_back.jpg` : null,
    }));
  }

  const r2 = createR2Client();
  const bucket = requireEnv("R2_BUCKET");

  // Pre-flight: refuse to overwrite sequence numbers already uploaded for this box.
  const pairCount = plannedPairs.length;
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
  console.log(`\nUploading ${pairCount} pair(s) as ${padSeq(startSeq)}–${padSeq(endSeq)} to box${boxNumber}/ …`);

  const results: CardPair[] = [];
  for (const pair of plannedPairs) {
    const frontKey = `box${boxNumber}/${pair.seq}_front.jpg`;
    const backKey = pair.back ? `box${boxNumber}/${pair.seq}_back.jpg` : null;

    const front = await toJpegBuffer(path.join(pair.front.dir, pair.front.file));
    await r2.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: frontKey,
        Body: front,
        ContentType: "image/jpeg",
      }),
    );

    if (pair.back && backKey) {
      const back = await toJpegBuffer(path.join(pair.back.dir, pair.back.file));
      await r2.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: backKey,
          Body: back,
          ContentType: "image/jpeg",
        }),
      );
    }

    results.push({ seq: pair.seq, frontKey, backKey });
  }
  return results;
}

function printUsageAndExit(): never {
  console.error("Usage: npm run upload -- [--dry-run] <folder> <boxNumber> [startSeq]");
  console.error("  e.g. npm run upload -- ./inbox/box01 01 1");
  console.error("  e.g. npm run upload -- --dry-run ./inbox/box02 02 1");
  process.exit(1);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const dryRun = rawArgs.includes(DRY_RUN_FLAG);
  const [folder, boxNumber, startSeqArg] = rawArgs.filter((arg) => arg !== DRY_RUN_FLAG);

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

  const pairs = await pairAndUpload(folder, boxNumber, startSeq, { dryRun });

  if (dryRun) {
    console.log(`\n${pairs.length} card pair(s) planned for box${boxNumber}/ — dry run, nothing uploaded.`);
    return;
  }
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
