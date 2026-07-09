// Unit tests for the pure logic in upload-photos.ts (orientation math and the
// stream-splitting/pairing/seq-assignment pipeline), plus a handful of
// integration-style tests that exercise pairAndUpload's --dry-run path and
// toJpegBuffer's landscape auto-rotate against real sharp-generated fixture
// images on disk. No R2 credentials are required or used anywhere here.
//
// Run: node --import tsx --test src/scripts/upload-photos.test.ts
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  effectiveDimensionsAfterExif,
  shouldRotateToPortrait,
  detectDistinctDevices,
  planStreams,
  toJpegBuffer,
  pairAndUpload,
} from "./upload-photos.js";
import type { PhotoEntry, StreamInput } from "./upload-photos.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeEntry(overrides: Partial<PhotoEntry> & { file: string }): PhotoEntry {
  return {
    dir: "/fixtures",
    exifTime: null,
    make: null,
    model: null,
    nameSeq: null,
    mtime: new Date(0),
    ...overrides,
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upload-photos-test-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Writes a synthetic (no real photo needed) JPEG fixture at the given raw
// pixel size, optionally with EXIF IFD0 tags (e.g. Make/Model) embedded.
async function writeSyntheticJpeg(
  filePath: string,
  options: { width: number; height: number; exif?: Record<string, string> },
): Promise<void> {
  const base = sharp({
    create: {
      width: options.width,
      height: options.height,
      channels: 3,
      background: { r: 120, g: 140, b: 160 },
    },
  });
  const withExif = options.exif ? base.withExif({ IFD0: options.exif }) : base;
  await withExif.jpeg().toFile(filePath);
}

async function withoutR2Env<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// Orientation math (pure)
// ---------------------------------------------------------------------------

describe("effectiveDimensionsAfterExif", () => {
  it("keeps raw dimensions for orientation 1 (normal)", () => {
    assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, 1), { width: 4032, height: 3024 });
  });

  it("keeps raw dimensions for orientation 3 (180° rotate, no swap)", () => {
    assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, 3), { width: 4032, height: 3024 });
  });

  it("keeps raw dimensions for orientations 2 and 4 (mirror only, no swap)", () => {
    assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, 2), { width: 4032, height: 3024 });
    assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, 4), { width: 4032, height: 3024 });
  });

  it("keeps raw dimensions when orientation is missing entirely", () => {
    assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, undefined), {
      width: 4032,
      height: 3024,
    });
  });

  for (const orientation of [5, 6, 7, 8]) {
    it(`swaps width/height for orientation ${orientation}`, () => {
      assert.deepEqual(effectiveDimensionsAfterExif(4032, 3024, orientation), {
        width: 3024,
        height: 4032,
      });
    });
  }
});

describe("shouldRotateToPortrait", () => {
  it("returns true when width exceeds height (landscape)", () => {
    assert.equal(shouldRotateToPortrait(4032, 3024), true);
  });

  it("returns false when height exceeds width (portrait)", () => {
    assert.equal(shouldRotateToPortrait(3024, 4032), false);
  });

  it("returns false for a square image", () => {
    assert.equal(shouldRotateToPortrait(3000, 3000), false);
  });

  it("flags a rotation when raw landscape pixels carry no swap-inducing orientation", () => {
    // The "auto-rotated and saved sideways" case: EXIF says normal (or is
    // absent), but the stored pixels are still physically landscape.
    const { width, height } = effectiveDimensionsAfterExif(4032, 3024, 1);
    assert.equal(shouldRotateToPortrait(width, height), true);
  });

  it("does not double-rotate when EXIF orientation already accounts for the sideways capture", () => {
    const { width, height } = effectiveDimensionsAfterExif(4032, 3024, 6);
    assert.equal(shouldRotateToPortrait(width, height), false);
  });
});

// ---------------------------------------------------------------------------
// Device-mixing detection (pure)
// ---------------------------------------------------------------------------

describe("detectDistinctDevices", () => {
  it("collapses entries that share the same make/model into one device", () => {
    const devices = detectDistinctDevices([
      { make: "Apple", model: "iPhone 13 Pro" },
      { make: "Apple", model: "iPhone 13 Pro" },
      { make: "Apple", model: "iPhone 13 Pro" },
    ]);
    assert.equal(devices.length, 1);
  });

  it("ignores entries with neither make nor model rather than treating them as a mismatch", () => {
    const devices = detectDistinctDevices([
      { make: "Apple", model: "iPhone 13 Pro" },
      { make: null, model: null },
      { make: null, model: null },
    ]);
    assert.equal(devices.length, 1);
  });

  it("reports every distinct make/model combination", () => {
    const devices = detectDistinctDevices([
      { make: "Apple", model: "iPhone 13 Pro" },
      { make: "Apple", model: "iPhone SE" },
      { make: "Samsung", model: "Galaxy S21" },
    ]);
    assert.equal(devices.length, 3);
  });
});

// ---------------------------------------------------------------------------
// Stream-splitting / pairing / seq-assignment (pure) — planStreams
// ---------------------------------------------------------------------------

describe("planStreams", () => {
  it("assigns continuous sequence numbers across streams, each pair drawn from a single stream", () => {
    const streamA: PhotoEntry[] = ["a1", "a2", "a3", "a4"].map((name, i) =>
      makeEntry({ file: `${name}.jpg`, exifTime: new Date(2024, 0, 1, 10, 0, i) }),
    );
    const streamB: PhotoEntry[] = ["b1", "b2"].map((name, i) =>
      makeEntry({ file: `${name}.jpg`, exifTime: new Date(2024, 0, 2, 10, 0, i) }),
    );
    const streams: StreamInput[] = [
      { label: "A", entries: streamA },
      { label: "B", entries: streamB },
    ];

    const { pairs } = planStreams(streams, 1);

    assert.equal(pairs.length, 3);
    assert.deepEqual(
      pairs.map((p) => [p.seq, p.streamLabel, p.front.file, p.back?.file ?? null]),
      [
        ["0001", "A", "a1.jpg", "a2.jpg"],
        ["0002", "A", "a3.jpg", "a4.jpg"],
        ["0003", "B", "b1.jpg", "b2.jpg"],
      ],
    );
  });

  it("gives an odd-count stream a null back at exactly its own end, never borrowing the next stream's front", () => {
    const streamA: PhotoEntry[] = ["a1", "a2", "a3"].map((name, i) =>
      makeEntry({ file: `${name}.jpg`, exifTime: new Date(2024, 0, 1, 10, 0, i) }),
    );
    const streamB: PhotoEntry[] = ["b1", "b2"].map((name, i) =>
      makeEntry({ file: `${name}.jpg`, exifTime: new Date(2024, 0, 2, 10, 0, i) }),
    );

    const { pairs, streamResults } = planStreams(
      [
        { label: "A", entries: streamA },
        { label: "B", entries: streamB },
      ],
      1,
    );

    assert.equal(pairs.length, 3);
    assert.deepEqual(
      pairs.map((p) => [p.seq, p.streamLabel, p.front.file, p.back?.file ?? null]),
      [
        ["0001", "A", "a1.jpg", "a2.jpg"],
        ["0002", "A", "a3.jpg", null],
        ["0003", "B", "b1.jpg", "b2.jpg"],
      ],
    );
    assert.equal(
      streamResults[0]?.warnings.some((w) => w.includes("Odd number of photos")),
      true,
    );
    assert.equal(streamResults[1]?.warnings.length, 0);
  });

  it("honors a non-default startSeq", () => {
    const streamA: PhotoEntry[] = ["a1", "a2"].map((name, i) =>
      makeEntry({ file: `${name}.jpg`, exifTime: new Date(2024, 0, 1, 10, 0, i) }),
    );
    const { pairs } = planStreams([{ label: null, entries: streamA }], 7);
    assert.equal(pairs[0]?.seq, "0007");
    assert.equal(pairs[0]?.streamLabel, null);
  });

  it("keeps flat single-stream behavior backward compatible (streamLabel stays null throughout)", () => {
    const entries: PhotoEntry[] = ["1", "2", "3", "4"].map((n, i) =>
      makeEntry({ file: `IMG_000${n}.jpg`, exifTime: new Date(2024, 0, 1, 10, 0, i) }),
    );
    const { pairs, streamResults } = planStreams([{ label: null, entries }], 1);
    assert.equal(streamResults.length, 1);
    assert.equal(streamResults[0]?.label, null);
    assert.equal(pairs.length, 2);
    assert.equal(
      pairs.every((p) => p.streamLabel === null),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// pairAndUpload --dry-run (integration: real temp dirs + synthetic fixtures)
// ---------------------------------------------------------------------------

describe("pairAndUpload dry run", () => {
  it("plans a flat folder without creating an R2 client or requiring any env vars", async () => {
    const dir = makeTempDir();
    await writeSyntheticJpeg(path.join(dir, "0001.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(dir, "0002.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(dir, "0003.jpg"), { width: 300, height: 400 });

    const pairs = await withoutR2Env(() => pairAndUpload(dir, "09", 1, { dryRun: true }));

    assert.equal(pairs.length, 2);
    assert.deepEqual(pairs[0], {
      seq: "0001",
      frontKey: "box09/0001_front.jpg",
      backKey: "box09/0001_back.jpg",
    });
    // Odd photo count (3) — the last pair has no back.
    assert.equal(pairs[1]?.backKey, null);
  });

  it("sequences a multi-stream (subfolder-per-phone) folder continuously in alphabetical order", async () => {
    const dir = makeTempDir();
    const alice = path.join(dir, "alice");
    const bob = path.join(dir, "bob");
    fs.mkdirSync(alice);
    fs.mkdirSync(bob);
    await writeSyntheticJpeg(path.join(alice, "0001.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(alice, "0002.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(bob, "0001.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(bob, "0002.jpg"), { width: 300, height: 400 });

    const pairs = await withoutR2Env(() => pairAndUpload(dir, "10", 1, { dryRun: true }));

    assert.equal(pairs.length, 2);
    assert.equal(pairs[0]?.seq, "0001");
    assert.equal(pairs[1]?.seq, "0002");
  });

  it("aborts with an ambiguous-layout error when loose photos and image subfolders both exist", async () => {
    const dir = makeTempDir();
    await writeSyntheticJpeg(path.join(dir, "0001.jpg"), { width: 300, height: 400 });
    const sub = path.join(dir, "alice");
    fs.mkdirSync(sub);
    await writeSyntheticJpeg(path.join(sub, "0001.jpg"), { width: 300, height: 400 });

    await assert.rejects(
      () => withoutR2Env(() => pairAndUpload(dir, "11", 1, { dryRun: true })),
      /ambiguous layout/,
    );
  });

  it("aborts with a clear error when no images exist anywhere in the folder", async () => {
    const dir = makeTempDir();
    await assert.rejects(
      () => withoutR2Env(() => pairAndUpload(dir, "12", 1, { dryRun: true })),
      /No image files/,
    );
  });

  it("aborts when a flat folder mixes photos from multiple camera devices", async () => {
    const dir = makeTempDir();
    await writeSyntheticJpeg(path.join(dir, "0001.jpg"), {
      width: 300,
      height: 400,
      exif: { Make: "Apple", Model: "iPhone 13 Pro" },
    });
    await writeSyntheticJpeg(path.join(dir, "0002.jpg"), {
      width: 300,
      height: 400,
      exif: { Make: "Samsung", Model: "Galaxy S21" },
    });

    await assert.rejects(
      () => withoutR2Env(() => pairAndUpload(dir, "13", 1, { dryRun: true })),
      /different camera devices/,
    );
  });

  it("aborts when a SINGLE multi-stream subfolder mixes photos from multiple camera devices", async () => {
    // A subfolder is supposed to be one phone's photos — a stray photo from a
    // different device landing in it must abort, exactly like the flat case,
    // not silently corrupt that one subfolder's pairing.
    const dir = makeTempDir();
    const alice = path.join(dir, "alice");
    const bob = path.join(dir, "bob");
    fs.mkdirSync(alice);
    fs.mkdirSync(bob);
    await writeSyntheticJpeg(path.join(alice, "0001.jpg"), {
      width: 300,
      height: 400,
      exif: { Make: "Apple", Model: "iPhone 13 Pro" },
    });
    await writeSyntheticJpeg(path.join(alice, "0002.jpg"), {
      width: 300,
      height: 400,
      exif: { Make: "Samsung", Model: "Galaxy S21" }, // stray photo from the wrong phone
    });
    await writeSyntheticJpeg(path.join(bob, "0001.jpg"), { width: 300, height: 400 });
    await writeSyntheticJpeg(path.join(bob, "0002.jpg"), { width: 300, height: 400 });

    await assert.rejects(
      () => withoutR2Env(() => pairAndUpload(dir, "14", 1, { dryRun: true })),
      /different camera devices/,
    );
  });
});

// ---------------------------------------------------------------------------
// toJpegBuffer landscape auto-rotate (sharp-generated fixtures, real pixels)
// ---------------------------------------------------------------------------

describe("toJpegBuffer landscape auto-rotate", () => {
  it("rotates a landscape source image (no EXIF orientation) to portrait output", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "landscape.jpg");
    await writeSyntheticJpeg(file, { width: 400, height: 300 });

    const buffer = await toJpegBuffer(file);
    const outMeta = await sharp(buffer).metadata();

    assert.equal(outMeta.width, 300);
    assert.equal(outMeta.height, 400);
  });

  it("leaves an already-portrait source image portrait (no unnecessary rotation)", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "portrait.jpg");
    await writeSyntheticJpeg(file, { width: 300, height: 400 });

    const buffer = await toJpegBuffer(file);
    const outMeta = await sharp(buffer).metadata();

    assert.equal(outMeta.width, 300);
    assert.equal(outMeta.height, 400);
  });

  it("leaves a square source image unrotated", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "square.jpg");
    await writeSyntheticJpeg(file, { width: 350, height: 350 });

    const buffer = await toJpegBuffer(file);
    const outMeta = await sharp(buffer).metadata();

    assert.equal(outMeta.width, 350);
    assert.equal(outMeta.height, 350);
  });
});
