// Console review report: everything worth physically pulling, grouped by box
// so it maps straight onto the labeled boxes the photos came from.
//   - checklist hits (rookie / error / hof / star), with the checklist notes
//     (variant caveats, aliases) re-derived so they show at decision time
//   - flagged cards (low-confidence IDs and suspected front/back mispairs)
// Usage: npm run report
import { neon } from "@neondatabase/serverless";
import {
  buildChecklistIndex,
  findBestMatch,
  type ChecklistIndex,
  type ChecklistRow,
} from "./checklist-match.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
  }
  return value;
}

interface ReportRow {
  id: number;
  image_front_url: string | null;
  player: string | null;
  team: string | null;
  year: number | null;
  brand: string | null;
  card_number: string | null;
  confidence: string | null;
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

async function main() {
  const sql = neon(requireEnv("NEON_DATABASE_URL"));
  const rows = (await sql`
    select id, image_front_url, player, team, year, brand, card_number,
           confidence, checklist_match, checklist_category, pairing_flag, status, condition_notes
    from cards order by image_front_url
  `) as unknown as ReportRow[];

  if (rows.length === 0) {
    console.log("No cards scanned yet.");
    return;
  }

  // Re-derive each hit's checklist row so variant/verify notes are visible
  // here, where the pull decision actually happens.
  const checklist = (await sql`
    select id, player, year, brand, set_name, card_number, category, notes
    from checklist order by id
  `) as unknown as ChecklistRow[];
  const index: ChecklistIndex = buildChecklistIndex(checklist);
  const noteFor = (row: ReportRow): string | null =>
    row.player === null ? null : (findBestMatch({ ...row, player: row.player }, index)?.notes ?? null);

  const boxes = [...new Set(rows.map(box))].sort();
  const categoryOrder = ["rookie", "error", "hof", "star"];

  console.log(`${rows.length} card(s) scanned across ${boxes.length} box(es).\n`);

  console.log("═══ SET ASIDE — checklist hits ═══");
  let anyHits = false;
  for (const b of boxes) {
    const hits = rows.filter((r) => box(r) === b && r.checklist_match);
    if (hits.length === 0) continue;
    anyHits = true;
    console.log(`\n${b} — pull ${hits.length} card(s):`);
    const sorted = [...hits].sort(
      (a, b2) =>
        categoryOrder.indexOf(a.checklist_category ?? "") -
        categoryOrder.indexOf(b2.checklist_category ?? ""),
    );
    for (const r of sorted) {
      const note = noteFor(r);
      console.log(
        `  [${(r.checklist_category ?? "?").toUpperCase().padEnd(6)}] ${describe(r)}${note ? `\n           ↳ ${note}` : ""}`,
      );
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

  console.log("\n═══ Totals by box ═══");
  for (const b of boxes) {
    const inBox = rows.filter((r) => box(r) === b);
    const hits = inBox.filter((r) => r.checklist_match).length;
    const flags = inBox.filter((r) => r.status === "flagged").length;
    console.log(`  ${b}: ${inBox.length} scanned, ${hits} set aside, ${flags} flagged`);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("Report failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
  process.exit(1);
});
