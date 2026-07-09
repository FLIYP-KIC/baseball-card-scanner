// Checklist matching (BUILD_PLAN Step 5): flags cards worth setting aside by
// matching identified cards against the seeded checklist table. Cheap local
// lookup — no AI calls. Run after each batch finishes identifying:
//   npm run checklist:match
//
// Matching is tolerant of how the vision model writes names ("Rafael Emilio
// Ramirez" matches a checklist row for "Rafael Ramirez"): both sides are
// normalized to first+last name, lowercased, with accents, punctuation,
// parentheticals, and Jr/Sr suffixes stripped.
//
// Checklist row semantics:
//   - null year or brand on a row = wildcard
//   - card_number is enforced only when both the row and the card have one
//   - when several rows match one card, category priority picks the winner:
//     rookie > error > hof > star
//
// Only cards with checklist_match = false are considered, so re-running after
// adding checklist entries picks up previously unmatched cards. To re-match
// everything from scratch (e.g. after correcting a category), first run:
//   update cards set checklist_match = false, checklist_category = null;
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const CATEGORY_PRIORITY: Record<string, number> = { rookie: 1, error: 2, hof: 3, star: 4 };
const NAME_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv"]);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name} — copy .env.example to .env and fill it in.`);
  }
  return value;
}

// "Rafael Emilio Ramírez" -> "rafael ramirez"; "Cal Ripken Jr." -> "cal ripken";
// "Dave Smith (David Stanley Smith)" -> "dave smith"
export function nameKey(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip combining accents left by NFD
    .replace(/\([^)]*\)/g, " ") // strip parentheticals
    .replace(/[.'’]/g, "") // join initials/apostrophes: J.R. -> jr, O'Neill -> oneill
    .replace(/[^a-z\s]/g, " ") // remaining punctuation and digits become spaces
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  while (tokens.length > 1 && NAME_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  if (tokens.length === 0) return "";
  if (tokens.length === 1) return tokens[0];
  return `${tokens[0]} ${tokens[tokens.length - 1]}`;
}

// "U-93" -> "u93", "98T" -> "98t", "033" -> "33"
export function numberKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^0+(?=\d)/, "");
}

function brandKey(raw: string): string {
  return raw.toLowerCase().trim();
}

export interface ChecklistRow {
  id: number;
  player: string;
  year: number | null;
  brand: string | null;
  set_name: string | null;
  card_number: string | null;
  category: string;
  notes: string | null;
}

export interface MatchableCard {
  player: string;
  year: number | null;
  brand: string | null;
  card_number: string | null;
}

interface CardRow extends MatchableCard {
  id: number;
  image_front_url: string | null;
}

function rowMatchesCard(row: ChecklistRow, card: MatchableCard): boolean {
  if (row.year !== null && row.year !== card.year) return false;
  if (row.brand !== null && (card.brand === null || brandKey(row.brand) !== brandKey(card.brand))) {
    return false;
  }
  // Enforce the number only when BOTH sides have one that survives
  // normalization — an empty or junk-only number ("", "#", "N/A") must behave
  // like an absent one, or valuable specific-number rows silently never match.
  if (row.card_number !== null && card.card_number !== null) {
    const rowNumber = numberKey(row.card_number);
    const cardNumber = numberKey(card.card_number);
    if (rowNumber !== "" && cardNumber !== "" && rowNumber !== cardNumber) return false;
  }
  return true;
}

export type ChecklistIndex = Map<string, ChecklistRow[]>;

export function buildChecklistIndex(rows: ChecklistRow[]): ChecklistIndex {
  const index: ChecklistIndex = new Map();
  for (const row of rows) {
    const key = nameKey(row.player);
    index.set(key, [...(index.get(key) ?? []), row]);
  }
  return index;
}

// Best checklist hit for a card, or null. Deterministic: category priority
// (rookie > error > hof > star), then lowest row id.
export function findBestMatch(card: MatchableCard, index: ChecklistIndex): ChecklistRow | null {
  const candidates = (index.get(nameKey(card.player)) ?? []).filter((row) =>
    rowMatchesCard(row, card),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort(
    (a, b) =>
      (CATEGORY_PRIORITY[a.category] ?? 9) - (CATEGORY_PRIORITY[b.category] ?? 9) || a.id - b.id,
  )[0];
}

// box01/0004_front.jpg -> "box01/0004" for "go pull this card" output
function cardLocation(card: CardRow): string {
  const match = card.image_front_url?.match(/^(box\d+)\/(\d+)_front\.jpg$/);
  return match ? `${match[1]}/${match[2]}` : `card #${card.id}`;
}

async function main() {
  const sql = neon(requireEnv("NEON_DATABASE_URL"));

  const checklist = (await sql`
    select id, player, year, brand, set_name, card_number, category, notes
    from checklist order by id
  `) as unknown as ChecklistRow[];
  if (checklist.length === 0) {
    console.error("The checklist table is empty — run `npm run db:seed` first.");
    process.exit(1);
  }

  const cards = (await sql`
    select id, image_front_url, player, year, brand, card_number
    from cards
    where checklist_match = false and player is not null
    order by image_front_url
  `) as unknown as CardRow[];
  if (cards.length === 0) {
    console.log("No unmatched identified cards to check — run a batch first (upload + enqueue).");
    return;
  }

  const index = buildChecklistIndex(checklist);
  const matchedIdsByCategory = new Map<string, number[]>();
  const matchLines: string[] = [];

  for (const card of cards) {
    const best = findBestMatch(card, index);
    if (best === null) continue;

    matchedIdsByCategory.set(best.category, [
      ...(matchedIdsByCategory.get(best.category) ?? []),
      card.id,
    ]);

    const cardDesc = `${card.year ?? "?"} ${card.brand ?? "?"} #${card.card_number ?? "?"}`;
    matchLines.push(
      `  ${cardLocation(card)}  ${card.player} (${cardDesc}) → ${best.category.toUpperCase()}${best.notes ? ` — ${best.notes}` : ""}`,
    );
  }

  // Persist before printing so the console never claims a match that a failed
  // update did not save.
  for (const [category, ids] of matchedIdsByCategory) {
    await sql`
      update cards set checklist_match = true, checklist_category = ${category}
      where id = any(${ids})
    `;
  }
  for (const line of matchLines) console.log(line);
  const matchedCount = matchLines.length;

  const byCategory = [...matchedIdsByCategory.entries()]
    .map(([category, ids]) => `${ids.length} ${category}`)
    .join(", ");
  console.log(
    `\nChecked ${cards.length} card(s): ${matchedCount} matched${byCategory ? ` (${byCategory})` : ""}, ${cards.length - matchedCount} commons (no checklist hit).`,
  );
  console.log("Run `npm run report` to see everything worth pulling, grouped by box.");
}

// Guarded so importing nameKey/numberKey (tests, future scripts) doesn't run the match.
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Checklist match failed:", message.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:****@"));
    process.exit(1);
  });
}
