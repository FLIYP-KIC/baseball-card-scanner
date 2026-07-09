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
// Each card is matched against the checklist twice if needed: first by its
// canonical "player" name, then — only if that finds nothing — by
// "player_printed" (the name exactly as printed on the card). A hit via
// either field counts as a match.
//
// If both exact lookups miss, a fuzzy layer compares the card's name against
// every checklist name with Damerau-Levenshtein edit distance: distance <=1
// (on long-enough names) auto-matches and is called out as a "NEAR MISS" so
// the checklist or the read can be corrected later; distance exactly 2 is too
// risky to auto-match but gets surfaced at the end for a human to verify.
//
// Checklist row semantics:
//   - null year or brand on a row = wildcard
//   - set_name and card_number are each enforced only when both the row and
//     the card have one; a row whose set_name matches the card's is preferred
//     over a wildcard sibling row (see compareByRelevance) — this
//     disambiguates same-year-and-brand variants like base Topps vs Topps
//     Traded when the card_number couldn't be read
//   - when several rows still tie, category priority picks the winner:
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

function normalizedText(raw: string): string {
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
  // Name exactly as printed on the card front. Optional so existing callers
  // that only ever populated `player` keep compiling unchanged.
  player_printed?: string | null;
  // Set/insert name (e.g. "Topps Traded" vs base "Topps"). Optional, same
  // backward-compatibility reason as player_printed. Most checklist rows and
  // most identified cards leave this null; it only disambiguates the rare
  // case where one player has multiple same-year-and-brand rookie variants.
  set_name?: string | null;
}

interface CardRow extends MatchableCard {
  id: number;
  image_front_url: string | null;
  player_printed: string | null;
}

function rowMatchesCard(row: ChecklistRow, card: MatchableCard): boolean {
  if (row.year !== null && row.year !== card.year) return false;
  if (
    row.brand !== null &&
    (card.brand === null || normalizedText(row.brand) !== normalizedText(card.brand))
  ) {
    return false;
  }
  // Enforce set_name only when both sides have a non-empty value — almost
  // every row and every card leaves it null, and an absent set_name must
  // never block an otherwise-correct match.
  if (row.set_name !== null && card.set_name != null) {
    const rowSet = normalizedText(row.set_name);
    const cardSet = normalizedText(card.set_name);
    if (rowSet !== "" && cardSet !== "" && rowSet !== cardSet) return false;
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

// Deterministic tie-break shared by fuzzy matching (and as the final
// tie-break for exact matching too): category priority (rookie > error > hof
// > star), then lowest row id.
function compareByCategoryThenId(a: ChecklistRow, b: ChecklistRow): number {
  return (CATEGORY_PRIORITY[a.category] ?? 9) - (CATEGORY_PRIORITY[b.category] ?? 9) || a.id - b.id;
}

// Exact matching only: when the card names a set_name, a candidate row whose
// set_name matches it exactly ranks ahead of a sibling wildcard (null
// set_name) row for the same player/year/brand — specificity beats a
// broader match, so e.g. a card read as "1982 Topps Traded" doesn't lose the
// far more valuable #98T Traded row to its base-Topps #21 sibling on an
// arbitrary id tie-break just because the card_number wasn't legible.
function compareByRelevance(card: MatchableCard) {
  return (a: ChecklistRow, b: ChecklistRow): number => {
    if (card.set_name != null) {
      const cardSet = normalizedText(card.set_name);
      const aSpecific = a.set_name !== null && normalizedText(a.set_name) === cardSet;
      const bSpecific = b.set_name !== null && normalizedText(b.set_name) === cardSet;
      if (aSpecific !== bSpecific) return aSpecific ? -1 : 1;
    }
    return compareByCategoryThenId(a, b);
  };
}

function pickBest(candidates: ChecklistRow[], card: MatchableCard): ChecklistRow | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort(compareByRelevance(card))[0];
}

function candidatesForName(name: string, card: MatchableCard, index: ChecklistIndex): ChecklistRow[] {
  return (index.get(nameKey(name)) ?? []).filter((row) => rowMatchesCard(row, card));
}

// Best EXACT checklist hit for a card, or null. Tries `player` first; if that
// finds nothing, falls back to `player_printed` (when present and distinct
// from `player` after normalization) — a hit via either field counts.
// Deterministic: set_name specificity first (see compareByRelevance), then
// category priority (rookie > error > hof > star), then lowest row id.
export function findBestMatch(card: MatchableCard, index: ChecklistIndex): ChecklistRow | null {
  const byPlayer = pickBest(candidatesForName(card.player, card, index), card);
  if (byPlayer !== null) return byPlayer;

  if (card.player_printed && nameKey(card.player_printed) !== nameKey(card.player)) {
    return pickBest(candidatesForName(card.player_printed, card, index), card);
  }
  return null;
}

// True Damerau-Levenshtein edit distance (insertions, deletions,
// substitutions, and transpositions of adjacent characters each cost 1) —
// catches vision misreads and checklist typos ("Ripkin" vs "Ripken") without
// pulling in a fuzzy-matching dependency. Pure function, no dependencies.
export function damerauLevenshtein(a: string, b: string): number {
  const aLen = a.length;
  const bLen = b.length;
  if (aLen === 0) return bLen;
  if (bLen === 0) return aLen;

  const maxDist = aLen + bLen;
  // lastRowForChar[c] = the row index (1-based, into `a`) where character c
  // last appeared — the classic Damerau-Levenshtein bookkeeping that lets
  // transpositions of ANY previously-seen pair cost 1, not just the last two
  // characters typed.
  const lastRowForChar = new Map<string, number>();

  // (aLen+2) x (bLen+2), 1-indexed with an extra sentinel row/col so the
  // transposition lookup never needs a bounds check.
  const d: number[][] = Array.from({ length: aLen + 2 }, () => new Array(bLen + 2).fill(0));
  d[0][0] = maxDist;
  for (let i = 0; i <= aLen; i++) {
    d[i + 1][0] = maxDist;
    d[i + 1][1] = i;
  }
  for (let j = 0; j <= bLen; j++) {
    d[0][j + 1] = maxDist;
    d[1][j + 1] = j;
  }

  for (let i = 1; i <= aLen; i++) {
    let lastMatchCol = 0;
    for (let j = 1; j <= bLen; j++) {
      const i1 = lastRowForChar.get(b[j - 1]) ?? 0;
      const j1 = lastMatchCol;
      let cost = 1;
      if (a[i - 1] === b[j - 1]) {
        cost = 0;
        lastMatchCol = j;
      }
      d[i + 1][j + 1] = Math.min(
        d[i][j] + cost, // substitution (or no-op when equal)
        d[i + 1][j] + 1, // insertion
        d[i][j + 1] + 1, // deletion
        d[i1][j1] + (i - i1 - 1) + 1 + (j - j1 - 1), // transposition
      );
    }
    lastRowForChar.set(a[i - 1], i);
  }

  return d[aLen + 1][bLen + 1];
}

// Fuzzy matching only ever runs after BOTH exact lookups miss, so any
// distance-0 candidate found here would be a contradiction — it would have
// already been found by the exact Map lookup above. Cap the sweep at 2 so we
// never do wasted work scoring wildly dissimilar names.
const FUZZY_MAX_DISTANCE = 2;
// Distance-1 only auto-matches when both names are long enough that a
// coincidental one-edit collision between two different people is unlikely
// ("Mays" vs "Mayo" must NOT match; "Cal Ripken" vs "Cal Ripkin" should).
const FUZZY_MIN_KEY_LENGTH_FOR_DISTANCE_ONE = 5;

interface FuzzyCandidate {
  row: ChecklistRow;
  distance: number;
  cardName: string; // raw player/player_printed text this candidate came from
  cardKey: string;
  checklistName: string; // raw checklist player text
  checklistKey: string;
}

// The card's distinct normalized name(s) — player, then player_printed if it
// normalizes differently — paired with the raw text so console output can
// show what was actually printed/read rather than the normalized key.
function nameSources(card: MatchableCard): Array<{ raw: string; key: string }> {
  const sources: Array<{ raw: string; key: string }> = [];
  const add = (raw: string | null | undefined) => {
    if (!raw) return;
    const key = nameKey(raw);
    if (key === "" || sources.some((source) => source.key === key)) return;
    sources.push({ raw, key });
  };
  add(card.player);
  add(card.player_printed);
  return sources;
}

function isBetterFuzzyCandidate(candidate: FuzzyCandidate, current: FuzzyCandidate): boolean {
  if (candidate.distance !== current.distance) return candidate.distance < current.distance;
  return compareByCategoryThenId(candidate.row, current.row) < 0;
}

// Closest checklist row to the card's name(s) within edit distance 2, or null
// if nothing is close enough to be worth mentioning. Still enforces
// year/brand/card_number like the exact path — a near-miss name match on the
// wrong year/brand isn't a candidate at all. When several candidates tie,
// prefer lowest distance, then category priority, then lowest id.
function findFuzzyCandidate(card: MatchableCard, index: ChecklistIndex): FuzzyCandidate | null {
  const sources = nameSources(card);
  if (sources.length === 0) return null;

  let best: FuzzyCandidate | null = null;
  for (const [checklistKey, rows] of index) {
    if (checklistKey === "") continue;
    for (const source of sources) {
      const distance = damerauLevenshtein(source.key, checklistKey);
      // distance 0 can't happen here (would have hit the exact Map lookup);
      // skipping it anyway keeps the intent explicit.
      if (distance === 0 || distance > FUZZY_MAX_DISTANCE) continue;
      for (const row of rows) {
        if (!rowMatchesCard(row, card)) continue;
        const candidate: FuzzyCandidate = {
          row,
          distance,
          cardName: source.raw,
          cardKey: source.key,
          checklistName: row.player,
          checklistKey,
        };
        if (best === null || isBetterFuzzyCandidate(candidate, best)) best = candidate;
      }
    }
  }
  return best;
}

function isFuzzyAutoMatch(candidate: FuzzyCandidate): boolean {
  if (candidate.distance !== 1) return false;
  return Math.min(candidate.cardKey.length, candidate.checklistKey.length) >= FUZZY_MIN_KEY_LENGTH_FOR_DISTANCE_ONE;
}

export interface NearMissInfo {
  cardName: string;
  checklistName: string;
}

export interface PossibleNearMiss {
  cardName: string;
  checklistName: string;
  distance: number;
}

export interface ChecklistMatchResult {
  match: { row: ChecklistRow; nearMiss: NearMissInfo | null } | null;
  possibleNearMiss: PossibleNearMiss | null;
}

// Full resolution for one card, in order:
//   1. Exact match via `player`, then `player_printed` (findBestMatch).
//   2. Only on a total miss, a fuzzy near-match: distance <=1 on long-enough
//      names auto-matches (returned with `nearMiss` set, for a "NEAR MISS"
//      console annotation); distance exactly 2 is too risky to auto-match,
//      so it comes back as `possibleNearMiss` instead, for the caller to
//      collect and print separately.
export function resolveChecklistMatch(card: MatchableCard, index: ChecklistIndex): ChecklistMatchResult {
  const exact = findBestMatch(card, index);
  if (exact !== null) return { match: { row: exact, nearMiss: null }, possibleNearMiss: null };

  const fuzzy = findFuzzyCandidate(card, index);
  if (fuzzy === null) return { match: null, possibleNearMiss: null };

  if (isFuzzyAutoMatch(fuzzy)) {
    return {
      match: { row: fuzzy.row, nearMiss: { cardName: fuzzy.cardName, checklistName: fuzzy.checklistName } },
      possibleNearMiss: null,
    };
  }

  if (fuzzy.distance === 2) {
    return {
      match: null,
      possibleNearMiss: {
        cardName: fuzzy.cardName,
        checklistName: fuzzy.checklistName,
        distance: fuzzy.distance,
      },
    };
  }

  // distance 1 but too short to trust — not a match, not worth listing either.
  return { match: null, possibleNearMiss: null };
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
    select id, image_front_url, player, player_printed, year, brand, set_name, card_number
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
  const possibleNearMisses: Array<{ location: string } & PossibleNearMiss> = [];

  for (const card of cards) {
    const { match, possibleNearMiss } = resolveChecklistMatch(card, index);

    if (possibleNearMiss !== null) {
      possibleNearMisses.push({ location: cardLocation(card), ...possibleNearMiss });
    }
    if (match === null) continue;

    matchedIdsByCategory.set(match.row.category, [
      ...(matchedIdsByCategory.get(match.row.category) ?? []),
      card.id,
    ]);

    const cardDesc = `${card.year ?? "?"} ${card.brand ?? "?"} #${card.card_number ?? "?"}`;
    const nearMissSuffix = match.nearMiss
      ? ` — NEAR MISS: card read "${match.nearMiss.cardName}", checklist has "${match.nearMiss.checklistName}"`
      : "";
    matchLines.push(
      `  ${cardLocation(card)}  ${card.player} (${cardDesc}) → ${match.row.category.toUpperCase()}${match.row.notes ? ` — ${match.row.notes}` : ""}${nearMissSuffix}`,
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

  if (possibleNearMisses.length > 0) {
    console.log("\nPossible near misses — verify checklist spelling or card read:");
    for (const pnm of possibleNearMisses) {
      console.log(`  ${pnm.location}  card read "${pnm.cardName}" vs checklist "${pnm.checklistName}"`);
    }
  }

  console.log("\nRun `npm run report` to see everything worth pulling, grouped by box.");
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
