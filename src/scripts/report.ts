// Console review report: everything worth physically pulling, grouped by box
// so it maps straight onto the labeled boxes the photos came from.
//   - checklist hits (rookie / error / hof / star), with the checklist notes
//     (variant caveats, aliases) re-derived so they show at decision time
//   - cards that clear the raw-value gate even without a checklist hit
//   - flagged cards (low-confidence IDs and suspected front/back mispairs)
//   - a compact skim list of identified-but-unmatched players, in case a
//     name means something to you that the checklist doesn't know about
// Usage: npm run report
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { VALUE_GATE_USD } from "../lib/config.js";
import {
  buildChecklistIndex,
  nameKey,
  numberKey,
  resolveChecklistMatch,
  type ChecklistIndex,
  type ChecklistRow,
  type MatchableCard,
} from "./checklist-match.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
  }
  return value;
}

export interface ReportRow {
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
  // Postgres numeric comes back as a string over the Neon HTTP driver — always
  // go through Number(...) before comparing, never compare the string directly.
  estimated_value: string | null;
  // Postgres `integer` returns as a native JS number over the Neon HTTP
  // driver (unlike `numeric`/`decimal`, which is stringified to avoid float
  // drift) — matches how `year` is already handled elsewhere in this file.
  // Display only — must never factor into passesValueGate, displayCategory,
  // or any other categorization/gating decision. See report.test.ts.
  estimated_grade: number | null;
  checklist_match: boolean;
  checklist_category: string | null;
  pairing_flag: boolean;
  status: string;
  condition_notes: string | null;
}

function box(row: ReportRow): string {
  return row.image_front_url?.match(/^(box\d+)\//)?.[1] ?? "unknown-box";
}

function seq(row: ReportRow): string {
  return row.image_front_url?.match(/^box\d+\/(\d+)_front/)?.[1] ?? `id ${row.id}`;
}

function describe(row: ReportRow): string {
  return `#${seq(row)}  ${row.player ?? "(unidentified)"} — ${row.year ?? "?"} ${row.brand ?? "?"} #${row.card_number ?? "?"} (${row.team ?? "?"})`;
}

// true only when there IS a numeric estimate and it clears the gate — a null
// estimate (vision didn't return one) never silently counts as a pass.
// Deliberately reads ONLY estimated_value — estimated_grade must never
// influence whether a card clears this gate (see report.test.ts).
export function passesValueGate(row: ReportRow): boolean {
  if (row.estimated_value === null) return false;
  const value = Number(row.estimated_value);
  return Number.isFinite(value) && value >= VALUE_GATE_USD;
}

// "~$12 raw" | "<$1 raw" | "value: ?" — printed on every set-aside line so the
// value that earned (or didn't earn) a card's spot is always visible.
function valueLabel(row: ReportRow): string {
  if (row.estimated_value === null) return "value: ?";
  const value = Number(row.estimated_value);
  if (!Number.isFinite(value)) return "value: ?";
  if (value < 1) return "<$1 raw";
  return `~$${Math.round(value)} raw`;
}

// ", ~7/10 (photo est.)" | "" — a word-level qualifier, not just a symbol: a
// bare number next to a real grading company's name reads as far more
// authoritative than intended on a quick skim, so this never says "PSA" and
// always spells out "photo est." rather than relying on a "~" alone.
export function gradeLabel(row: ReportRow): string {
  if (row.estimated_grade === null || !Number.isFinite(row.estimated_grade)) return "";
  return `, ~${row.estimated_grade}/10 (photo est.)`;
}

// Pseudo-category used only for sorting/labeling set-aside lines: checklist
// hits show their real category, value-only cards show as "value" -> [VALUE].
// Deliberately reads ONLY checklist_match/checklist_category — estimated_grade
// must never influence which category a card is shown under (see report.test.ts).
export function displayCategory(row: ReportRow): string {
  return row.checklist_match ? (row.checklist_category ?? "?") : "value";
}

function categoryLabel(category: string): string {
  return category === "value" ? "VALUE" : category.toUpperCase();
}

// Same player+year+brand+card_number tuple appearing on more than one card
// anywhere in the library — likely two scans of the same physical card (or
// a genuine duplicate pull). Only built from fully-specified rows: two cards
// that are BOTH missing (say) card_number are not treated as duplicates of
// each other just because they share a blank.
function duplicateKey(row: ReportRow): string | null {
  if (row.player === null || row.year === null || row.brand === null || row.card_number === null) {
    return null;
  }
  const playerPart = nameKey(row.player);
  const numberPart = numberKey(row.card_number);
  const brandPart = row.brand.toLowerCase().trim();
  if (playerPart === "" || numberPart === "" || brandPart === "") return null;
  return `${playerPart}|${row.year}|${brandPart}|${numberPart}`;
}

function buildDuplicateCounts(rows: ReportRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = duplicateKey(row);
    if (key === null) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

interface SkimGroup {
  displayName: string;
  count: number;
  years: Set<number | null>;
  brands: Set<string | null>;
}

// One line per distinct (normalized) player name among identified cards with
// no checklist hit and no value-gate pass — a compact safety net for names
// that mean something to a human but not to the checklist. Grouped on the
// same normalized nameKey the matcher uses, so OCR/vision spelling variants
// of one player don't fragment into separate lines; the most common raw
// spelling in the group is used as the display name (ties broken by text).
function buildSkimGroups(rows: ReportRow[]): SkimGroup[] {
  const groups = new Map<
    string,
    { nameCounts: Map<string, number>; count: number; years: Set<number | null>; brands: Set<string | null> }
  >();

  for (const row of rows) {
    const raw = (row.player ?? row.player_printed ?? "").trim();
    if (raw === "") continue;
    const key = nameKey(raw);
    if (key === "") continue;
    const group = groups.get(key) ?? {
      nameCounts: new Map<string, number>(),
      count: 0,
      years: new Set<number | null>(),
      brands: new Set<string | null>(),
    };
    group.count += 1;
    group.nameCounts.set(raw, (group.nameCounts.get(raw) ?? 0) + 1);
    group.years.add(row.year);
    group.brands.add(row.brand);
    groups.set(key, group);
  }

  const result: SkimGroup[] = [...groups.values()].map((group) => ({
    displayName: [...group.nameCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
    count: group.count,
    years: group.years,
    brands: group.brands,
  }));
  return result.sort((a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName));
}

// " (1978 Topps)" when every card in the group shares one known year AND one
// known brand, else "" — mixed or unknown year/brand isn't worth claiming.
function uniformSuffix(group: SkimGroup): string {
  if (group.years.size !== 1 || group.brands.size !== 1) return "";
  const [year] = group.years;
  const [brand] = group.brands;
  if (year === null || brand === null) return "";
  return ` (${year} ${brand})`;
}

async function main() {
  const sql = neon(requireEnv("NEON_DATABASE_URL"));
  const rows = (await sql`
    select id, image_front_url, player, player_printed, team, year, brand, set_name, card_number,
           confidence, estimated_value, estimated_grade, checklist_match, checklist_category,
           pairing_flag, status, condition_notes
    from cards order by image_front_url
  `) as unknown as ReportRow[];

  if (rows.length === 0) {
    console.log("No cards scanned yet.");
    return;
  }

  // Re-derive each hit's checklist row so variant/verify notes are visible
  // here, where the pull decision actually happens. Uses the same
  // player -> player_printed -> fuzzy resolution as `checklist:match`, so a
  // card that only matched on a near-miss still shows its checklist notes.
  const checklist = (await sql`
    select id, player, year, brand, set_name, card_number, category, notes
    from checklist order by id
  `) as unknown as ChecklistRow[];
  const index: ChecklistIndex = buildChecklistIndex(checklist);
  interface MatchInfo {
    note: string | null;
    nearMiss: boolean;
  }
  const matchInfoFor = (row: ReportRow): MatchInfo => {
    if (row.player === null && row.player_printed === null) return { note: null, nearMiss: false };
    const card: MatchableCard = {
      player: row.player ?? row.player_printed ?? "",
      player_printed: row.player_printed,
      year: row.year,
      brand: row.brand,
      set_name: row.set_name,
      card_number: row.card_number,
    };
    const { match } = resolveChecklistMatch(card, index);
    if (match === null) return { note: null, nearMiss: false };
    return { note: match.row.notes, nearMiss: match.nearMiss !== null };
  };

  const duplicateCounts = buildDuplicateCounts(rows);
  const duplicateCountFor = (row: ReportRow): number => {
    const key = duplicateKey(row);
    return key === null ? 1 : (duplicateCounts.get(key) ?? 1);
  };
  const dupSuffixFor = (row: ReportRow): string => {
    const count = duplicateCountFor(row);
    return count > 1 ? ` x${count}` : "";
  };

  const boxes = [...new Set(rows.map(box))].sort();
  const categoryOrder = ["rookie", "error", "hof", "star", "value"];
  const byDisplayCategory = (a: ReportRow, b2: ReportRow): number =>
    categoryOrder.indexOf(displayCategory(a)) - categoryOrder.indexOf(displayCategory(b2));

  console.log(`${rows.length} card(s) scanned across ${boxes.length} box(es).\n`);

  console.log("═══ SET ASIDE — checklist hits ═══");
  let anyHits = false;
  for (const b of boxes) {
    const setAside = rows.filter((r) => box(r) === b && (r.checklist_match || passesValueGate(r)));
    if (setAside.length === 0) continue;
    anyHits = true;
    console.log(`\n${b} — pull ${setAside.length} card(s):`);

    // Anything that clears the value gate leads (checklist hits keep their
    // real category label; value-only cards show as [VALUE]). Checklist hits
    // that DON'T clear the gate drop into their own subsection below instead
    // of mixing in at face value.
    const primary = setAside.filter((r) => passesValueGate(r));
    const belowThreshold = setAside.filter((r) => r.checklist_match && !passesValueGate(r));

    for (const r of [...primary].sort(byDisplayCategory)) {
      const { note, nearMiss } = r.checklist_match ? matchInfoFor(r) : { note: null, nearMiss: false };
      const fuzzyTag = nearMiss ? " ⚑FUZZY" : "";
      console.log(
        `  [${categoryLabel(displayCategory(r)).padEnd(6)}]${fuzzyTag} ${describe(r)}${dupSuffixFor(r)} — ${valueLabel(r)}${gradeLabel(r)}${note ? `\n           ↳ ${note}` : ""}`,
      );
    }

    if (belowThreshold.length > 0) {
      console.log(`  Below $${VALUE_GATE_USD} value threshold (checklist hits — your call):`);
      for (const r of [...belowThreshold].sort(byDisplayCategory)) {
        const { note, nearMiss } = matchInfoFor(r);
        const fuzzyTag = nearMiss ? " ⚑FUZZY" : "";
        console.log(
          `    [${categoryLabel(displayCategory(r)).padEnd(6)}]${fuzzyTag} ${describe(r)}${dupSuffixFor(r)} — ${valueLabel(r)}${gradeLabel(r)}${note ? `\n             ↳ ${note}` : ""}`,
        );
      }
    }
  }
  if (!anyHits) console.log("(none yet — run `npm run checklist:match` after a batch identifies)");

  const flagged = rows.filter((r) => r.status === "flagged");
  console.log("\n═══ NEEDS REVIEW — flagged by vision ═══");
  if (flagged.length === 0) {
    console.log("(none)");
  } else {
    for (const r of flagged) {
      const why = r.pairing_flag
        ? "possible front/back mispair"
        : r.player === null
          ? "no identification saved"
          : `low confidence ${r.confidence ?? "?"}`;
      console.log(`  ${box(r)} ${describe(r)} — ${why}`);
    }
  }

  // Cards that are identified but got neither a checklist hit nor a value-gate
  // pass — already-surfaced cards are deliberately excluded so this stays a
  // short, genuinely-new-information list rather than a rehash of the above.
  const skimPool = rows.filter(
    (r) => !r.checklist_match && !passesValueGate(r) && (r.player !== null || r.player_printed !== null),
  );
  const skimGroups = buildSkimGroups(skimPool);
  console.log("\n═══ NO CHECKLIST HIT — skim for names you recognize ═══");
  if (skimGroups.length === 0) {
    console.log("(none)");
  } else {
    for (const group of skimGroups) {
      console.log(`  ${group.displayName} x${group.count}${uniformSuffix(group)}`);
    }
  }

  console.log("\n═══ Totals by box ═══");
  for (const b of boxes) {
    const inBox = rows.filter((r) => box(r) === b);
    const setAsideCount = inBox.filter((r) => r.checklist_match || passesValueGate(r)).length;
    const flags = inBox.filter((r) => r.status === "flagged").length;
    const duplicates = inBox.filter((r) => duplicateCountFor(r) > 1).length;
    console.log(
      `  ${b}: ${inBox.length} scanned, ${setAsideCount} set aside, ${flags} flagged, ${duplicates} duplicates`,
    );
  }
}

// Guarded so importing exported helpers (tests, future scripts) doesn't run
// the report — this was previously unguarded and would call process.exit(1)
// on mere import if NEON_DATABASE_URL wasn't set, which is exactly what
// happened the first time a test file imported this module.
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Report failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
    process.exit(1);
  });
}
