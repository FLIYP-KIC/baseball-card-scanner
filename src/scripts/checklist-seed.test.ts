// Validates the checklist seed file against the conventions the seed runner and
// the matcher depend on. Pure file parsing — no DB. Run:
//   node --import tsx --test src/scripts/checklist-seed.test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { nameKey } from "./checklist-match.js";

const SEED_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../db/seeds/checklist-1976-1989.sql",
);
const SEED_SQL = fs.readFileSync(SEED_PATH, "utf8");

const VALID_CATEGORIES = new Set(["rookie", "hof", "star", "error"]);
// Mirrors the seed runner's splitter in src/scripts/seed.ts exactly.
const STATEMENT_SPLIT = /;\s*(?:\n|$)/;

interface SeedRow {
  player: string;
  year: number | null;
  brand: string | null;
  set_name: string | null;
  card_number: string | null;
  category: string;
  notes: string | null;
}

// Strips leading blank and -- comment lines so a statement can be classified
// by its first real keyword (the seed file has a comment header before each insert).
function stripLeadingComments(statement: string): string {
  return statement
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("--");
    })
    .join("\n")
    .trim();
}

// Tokenizes one VALUES row. A string literal is '...' — and because the file
// forbids apostrophes inside literals, `'[^']*'` always captures a whole field
// (commas and digits inside a note stay inside the literal, never split out).
function parseRow(inner: string): SeedRow {
  const tokens = inner.match(/'[^']*'|null|\d+/g) ?? [];
  assert.equal(
    tokens.length,
    7,
    `expected 7 fields, got ${tokens.length} in row: (${inner.trim()})`,
  );
  const asText = (token: string): string | null =>
    token === "null" ? null : token.replace(/^'|'$/g, "");
  const yearToken = tokens[1];
  return {
    player: asText(tokens[0]) ?? "",
    year: yearToken === "null" ? null : Number(yearToken),
    brand: asText(tokens[2]),
    set_name: asText(tokens[3]),
    card_number: asText(tokens[4]),
    category: asText(tokens[5]) ?? "",
    notes: asText(tokens[6]),
  };
}

function parseSeedRows(sql: string): SeedRow[] {
  const rows: SeedRow[] = [];
  for (const statement of sql.split(STATEMENT_SPLIT)) {
    const body = stripLeadingComments(statement);
    if (!/^insert\s+into\s+checklist/i.test(body)) continue;
    // Everything after the first `values` is the value-rows list; the column
    // list before it never contains a value paren we care about.
    const valuesPart = body.split(/\bvalues\b/i)[1] ?? "";
    for (const match of valuesPart.matchAll(/\(([^)]*)\)/g)) {
      rows.push(parseRow(match[1]));
    }
  }
  return rows;
}

const rows = parseSeedRows(SEED_SQL);

test("seed parses a substantial number of rows", () => {
  assert.ok(rows.length > 250, `expected >250 rows, got ${rows.length}`);
});

test("every category is valid", () => {
  for (const row of rows) {
    assert.ok(
      VALID_CATEGORIES.has(row.category),
      `invalid category "${row.category}" for ${row.player}`,
    );
  }
});

test("no string literal contains a semicolon (would break the statement splitter)", () => {
  for (const literal of SEED_SQL.match(/'[^']*'/g) ?? []) {
    assert.ok(!literal.includes(";"), `semicolon inside literal: ${literal}`);
  }
});

test("no apostrophes inside field values (7-field parse per row already enforces this)", () => {
  // A stray apostrophe would make parseRow see the wrong token count and throw
  // above; this test documents the guarantee and re-checks the raw insert bodies.
  for (const statement of SEED_SQL.split(STATEMENT_SPLIT)) {
    const body = stripLeadingComments(statement);
    if (!/^insert\s+into\s+checklist/i.test(body)) continue;
    const valuesPart = body.split(/\bvalues\b/i)[1] ?? "";
    // Even number of quotes total means every literal is properly closed.
    const quoteCount = (valuesPart.match(/'/g) ?? []).length;
    assert.equal(quoteCount % 2, 0, "odd number of single quotes — an unescaped apostrophe?");
  }
});

test("every rookie row has both a year and a brand", () => {
  for (const row of rows.filter((r) => r.category === "rookie")) {
    assert.ok(row.year !== null, `rookie ${row.player} missing year`);
    assert.ok(row.brand !== null, `rookie ${row.player} missing brand`);
  }
});

test("no exact-duplicate rows", () => {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.player,
      row.year,
      row.brand,
      row.set_name,
      row.card_number,
      row.category,
      row.notes,
    ]);
    assert.ok(!seen.has(key), `duplicate row: ${key}`);
    seen.add(key);
  }
});

test("wildcard rows do not collide on normalized name across different players", () => {
  // A wildcard (null year AND null brand) flags every card of that player, so
  // two DIFFERENT players sharing a normalized name would cross-flag. Same
  // player under two spellings (alias rows) is allowed.
  const byKey = new Map<string, Set<string>>();
  for (const row of rows.filter((r) => r.year === null && r.brand === null)) {
    const key = nameKey(row.player);
    byKey.set(key, (byKey.get(key) ?? new Set()).add(row.player));
  }
  for (const [key, players] of byKey) {
    assert.equal(
      players.size,
      1,
      `wildcard nameKey "${key}" maps to multiple players: ${[...players].join(", ")}`,
    );
  }
});

test("statement-split safety: every statement is a truncate or insert", () => {
  for (const statement of SEED_SQL.split(STATEMENT_SPLIT)) {
    const body = stripLeadingComments(statement);
    if (body.length === 0) continue;
    assert.ok(
      /^(truncate|insert)\b/i.test(body),
      `statement does not start with truncate/insert: ${body.slice(0, 60)}`,
    );
  }
});

test("card numbers are only present alongside a specific year and brand", () => {
  // A wildcard with a card number would never be reachable (wildcards ignore
  // number); guards against a malformed row.
  for (const row of rows.filter((r) => r.card_number !== null)) {
    assert.ok(
      row.year !== null && row.brand !== null,
      `${row.player} has a card_number but is missing year/brand`,
    );
  }
});
