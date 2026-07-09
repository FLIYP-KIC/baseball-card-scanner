// Google Sheets export (BUILD_PLAN Step 7): mirrors the cards table into a
// spreadsheet so the physical box/pull review can happen away from a
// terminal. Every run fully replaces three tabs — this is a mirror, not an
// append log, so the sheet can never drift out of sync with the database:
//   - "Library": every scanned card
//   - "Set Aside": checklist hits and cards clearing the value gate (the
//     physical pull list — see VALUE_GATE_USD in lib/config.ts)
//   - "Flagged": cards routed to manual review, with a reason
// Usage: npm run export
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { google, sheets_v4 } from "googleapis";
import { VALUE_GATE_USD } from "../lib/config.js";

const SPREADSHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TAB_NAMES = ["Library", "Set Aside", "Flagged"];

const LIBRARY_HEADER = [
  "Box",
  "Seq",
  "Player",
  "As Printed",
  "Team",
  "Year",
  "Brand",
  "Set",
  "Card #",
  "Confidence",
  "Est. Grade (photo, not PSA)",
  "Condition",
  "Est Value (USD)",
  "Category",
  "Gate",
  "Pairing Flag",
  "Status",
  "Condition Notes",
];
const FLAGGED_HEADER = [...LIBRARY_HEADER, "Why"];

// What a Sheets cell can hold — RAW input keeps these as their native type
// (numbers/booleans stay sortable/filterable instead of becoming text).
type CellValue = string | number | boolean;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
  }
  return value;
}

export interface CardRow {
  id: number;
  image_front_url: string | null;
  player: string | null;
  player_printed: string | null;
  team: string | null;
  year: number | null;
  brand: string | null;
  set_name: string | null;
  card_number: string | null;
  confidence: string | null;
  estimated_value: string | null;
  // Postgres `integer` returns as a native JS number over the Neon HTTP
  // driver (unlike `numeric`/`decimal`, which is stringified to avoid float
  // drift) — matches how `year` is already handled elsewhere in this file.
  // Display only — must never factor into overValueGate, isSetAside, or any
  // other categorization/gating decision. See export-to-sheet.test.ts.
  estimated_grade: number | null;
  condition_proxy: string | null;
  condition_notes: string | null;
  checklist_match: boolean;
  checklist_category: string | null;
  pairing_flag: boolean;
  status: string;
}

function box(row: CardRow): string {
  return row.image_front_url?.match(/^(box\d+)\//)?.[1] ?? "unknown-box";
}

function seq(row: CardRow): string {
  return row.image_front_url?.match(/^box\d+\/(\d+)_front/)?.[1] ?? `id ${row.id}`;
}

// Seq stays a zero-padded string everywhere else (it's a text image key, not
// a count) — only parsed to a number here, for sorting Set Aside.
function seqNumber(row: CardRow): number {
  const value = Number(seq(row));
  return Number.isNaN(value) ? 0 : value;
}

function compareBoxThenSeq(a: CardRow, b: CardRow): number {
  const boxCompare = box(a).localeCompare(box(b));
  return boxCompare !== 0 ? boxCompare : seqNumber(a) - seqNumber(b);
}

// confidence/estimated_value round-trip through the Neon driver as strings
// (Postgres `numeric` is stringified to avoid float drift) — Number() them
// for the sheet so the columns sort and filter like numbers there.
function numericCell(value: string | null): number | "" {
  return value === null ? "" : Number(value);
}

function estimatedValueNumber(row: CardRow): number | null {
  return row.estimated_value === null ? null : Number(row.estimated_value);
}

// Deliberately reads ONLY estimated_value — estimated_grade must never
// influence whether a card clears this gate (see export-to-sheet.test.ts).
export function overValueGate(row: CardRow): boolean {
  const value = estimatedValueNumber(row);
  return value !== null && value >= VALUE_GATE_USD;
}

// "pass" = the estimated value alone clears the gate; "below" = in Set Aside
// only because of a checklist hit whose value doesn't clear it; "" = neither
// (Library only). Value is checked first so a checklist hit that also clears
// the gate reports "pass", not "below".
function gateLabel(row: CardRow): "pass" | "below" | "" {
  if (overValueGate(row)) return "pass";
  if (row.checklist_match) return "below";
  return "";
}

// Same predicate as "gateLabel isn't empty" — kept as its own function so the
// Set Aside filter reads as intent rather than a side effect of the label.
// Deliberately reads ONLY checklist_match and overValueGate (estimated_value)
// — estimated_grade must never influence this (see export-to-sheet.test.ts).
export function isSetAside(row: CardRow): boolean {
  return row.checklist_match || overValueGate(row);
}

function why(row: CardRow): string {
  if (row.pairing_flag) return "possible front/back mispair";
  if (row.player === null) return "no identification saved";
  return `low confidence ${row.confidence ?? "?"}`;
}

function rowToCells(row: CardRow): CellValue[] {
  return [
    box(row),
    seq(row),
    row.player ?? "",
    row.player_printed ?? "",
    row.team ?? "",
    row.year ?? "",
    row.brand ?? "",
    row.set_name ?? "",
    row.card_number ?? "",
    numericCell(row.confidence),
    row.estimated_grade ?? "",
    row.condition_proxy ?? "",
    numericCell(row.estimated_value),
    row.checklist_category ?? "",
    gateLabel(row),
    row.pairing_flag,
    row.status,
    row.condition_notes ?? "",
  ];
}

// GOOGLE_SHEETS_CREDENTIALS is either a path to a service-account key file or
// the key JSON itself, detected by whether the trimmed value looks like an
// object literal. The parsed JSON is handed straight to GoogleAuth, which
// only cares about a handful of string fields (client_email, private_key,
// ...) at token-request time — typing it any tighter here would just fight
// the library's own (deliberately loose) credentials type.
function resolveCredentials(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return { keyFile: trimmed };
  }
  try {
    return { credentials: JSON.parse(trimmed) };
  } catch (err) {
    throw new Error(
      `GOOGLE_SHEETS_CREDENTIALS looks like inline JSON (starts with "{") but failed to parse: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// A1 notation requires single-quoting sheet titles that contain spaces
// ("Set Aside") — quote all of them so this doesn't silently break if a tab
// is ever renamed to something else with a space or punctuation.
function quoteSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

async function ensureTabsExist(sheets: sheets_v4.Sheets, spreadsheetId: string): Promise<void> {
  const current = await sheets.spreadsheets.get({ spreadsheetId });
  const existingTitles = new Set(
    (current.data.sheets ?? [])
      .map((sheet) => sheet.properties?.title)
      .filter((title): title is string => Boolean(title)),
  );
  const missing = TAB_NAMES.filter((name) => !existingTitles.has(name));
  if (missing.length === 0) return;

  try {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
      },
    });
  } catch (err) {
    // batchUpdate is all-or-nothing, so a tab created between the get()
    // above and here (a concurrent run, a manual edit) would fail this whole
    // call — tolerate that specific case since the end state we want (the
    // tab exists) is already true.
    const message = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(message)) throw err;
  }
}

// Rewrites the tab start-to-finish so it's always a faithful mirror of the
// database, never a stale append log — but writes the NEW data first and only
// clears a leftover stale tail afterward, so a failure partway through leaves
// the tab's OLD complete data intact rather than empty. (Clear-then-write has
// a window where a crash leaves the tab truly empty; write-then-trim doesn't.)
async function writeTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tab: string,
  header: string[],
  rows: CellValue[][],
): Promise<number> {
  const quotedTab = quoteSheetTitle(tab);

  const existing = await sheets.spreadsheets.values.get({ spreadsheetId, range: quotedTab });
  const existingRowCount = existing.data.values?.length ?? 0;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quotedTab}!A1`,
    valueInputOption: "RAW",
    requestBody: { values: [header, ...rows] },
  });

  const newRowCount = rows.length + 1; // + header
  if (existingRowCount > newRowCount) {
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `${quotedTab}!A${newRowCount + 1}:Z${existingRowCount}`,
    });
  }
  return rows.length;
}

// Sheets/gaxios errors carry the HTTP status as `.status` (and sometimes
// `.code`) rather than a type worth importing just for this — read it
// duck-typed instead.
function describeSheetsError(err: unknown): string | null {
  const candidate = err as { status?: unknown; code?: unknown } | null | undefined;
  const status = Number(candidate?.status ?? candidate?.code);
  if (status === 403) {
    return "Sheets API denied access (403) — share the spreadsheet with the service account's client_email as Editor.";
  }
  if (status === 404) {
    return "Sheets API returned 404 — check GOOGLE_SHEET_ID matches the ID in the spreadsheet's URL.";
  }
  return null;
}

interface TabResult {
  tab: string;
  count: number | null;
  error: string | null;
}

async function main() {
  const sheetId = requireEnv("GOOGLE_SHEET_ID");
  const auth = new google.auth.GoogleAuth({
    ...resolveCredentials(requireEnv("GOOGLE_SHEETS_CREDENTIALS")),
    scopes: [SPREADSHEETS_SCOPE],
  });
  const sheets = google.sheets({ version: "v4", auth });

  const sql = neon(requireEnv("NEON_DATABASE_URL"));
  const rows = (await sql`
    select id, image_front_url, player, player_printed, team, year, brand, set_name,
           card_number, confidence, estimated_value, estimated_grade, condition_proxy,
           condition_notes, checklist_match, checklist_category, pairing_flag, status
    from cards order by image_front_url
  `) as unknown as CardRow[];

  await ensureTabsExist(sheets, sheetId);

  const setAsideRows = rows.filter(isSetAside).sort(compareBoxThenSeq);
  const flaggedRows = rows.filter((row) => row.status === "flagged");

  // Each tab is written independently so one tab's failure (a dropped
  // connection, a quota error) doesn't abort the others — and the summary
  // below makes exactly which tab(s) failed unambiguous, rather than a
  // generic top-level error leaving the sheet's actual state a guess.
  const results: TabResult[] = [];
  const tryWriteTab = async (tab: string, header: string[], tabRows: CellValue[][]): Promise<void> => {
    try {
      const count = await writeTab(sheets, sheetId, tab, header, tabRows);
      results.push({ tab, count, error: null });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hint = describeSheetsError(err);
      results.push({ tab, count: null, error: hint ? `${message} — ${hint}` : message });
    }
  };

  await tryWriteTab("Library", LIBRARY_HEADER, rows.map(rowToCells));
  await tryWriteTab("Set Aside", LIBRARY_HEADER, setAsideRows.map(rowToCells));
  await tryWriteTab("Flagged", FLAGGED_HEADER, flaggedRows.map((row) => [...rowToCells(row), why(row)]));

  for (const result of results) {
    if (result.error === null) {
      console.log(`${result.tab}: ${result.count} row(s) — OK`);
    } else {
      console.error(`${result.tab}: FAILED — ${result.error}`);
    }
  }
  console.log(`\nSheet: https://docs.google.com/spreadsheets/d/${sheetId}`);

  if (results.some((result) => result.error !== null)) {
    process.exit(1);
  }
}

// Guarded so importing helpers (tests, future scripts) doesn't run the export.
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Export failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
    const hint = describeSheetsError(err);
    if (hint) console.error(hint);
    process.exit(1);
  });
}
