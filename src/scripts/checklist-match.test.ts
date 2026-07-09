// Unit tests for the checklist-matching layer. Pure functions only — no
// network, no database. Run with:
//   node --import tsx --test src/scripts/checklist-match.test.ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildChecklistIndex,
  damerauLevenshtein,
  findBestMatch,
  nameKey,
  numberKey,
  resolveChecklistMatch,
  type ChecklistRow,
  type MatchableCard,
} from "./checklist-match.js";

// Small factories so each test only spells out the fields it cares about.
function makeRow(overrides: Partial<ChecklistRow> & Pick<ChecklistRow, "id" | "player">): ChecklistRow {
  return {
    year: null,
    brand: null,
    set_name: null,
    card_number: null,
    category: "star",
    notes: null,
    ...overrides,
  };
}

function makeCard(overrides: Partial<MatchableCard> & Pick<MatchableCard, "player">): MatchableCard {
  return {
    year: null,
    brand: null,
    card_number: null,
    ...overrides,
  };
}

describe("nameKey", () => {
  test("normalizes real vision-output name variants to first+last, lowercased", () => {
    assert.equal(nameKey("Rafael Emilio Ramirez"), "rafael ramirez");
    assert.equal(nameKey("Dave Smith (David Stanley Smith)"), "dave smith");
    assert.equal(nameKey("Cal Ripken Jr."), "cal ripken");
    assert.equal(nameKey("Rafael Ramírez"), "rafael ramirez");
  });

  test("joins initials so J.R. and JR normalize identically", () => {
    assert.equal(nameKey("J.R. Richard"), "jr richard");
    assert.equal(nameKey("JR Richard"), "jr richard");
  });
});

describe("numberKey", () => {
  test("normalizes card-number formatting variants", () => {
    assert.equal(numberKey("U-93"), "u93");
    assert.equal(numberKey("98T"), "98t");
    assert.equal(numberKey("033"), "33");
    assert.equal(numberKey("#482"), "482");
  });
});

describe("damerauLevenshtein", () => {
  test("handles the base edit operations", () => {
    assert.equal(damerauLevenshtein("", ""), 0);
    assert.equal(damerauLevenshtein("abc", "abc"), 0);
    assert.equal(damerauLevenshtein("abc", "abd"), 1); // substitution
    assert.equal(damerauLevenshtein("abc", "ab"), 1); // deletion
    assert.equal(damerauLevenshtein("abc", "abcd"), 1); // insertion
    assert.equal(damerauLevenshtein("kitten", "sitting"), 3); // classic Levenshtein reference case
  });

  test("counts an adjacent transposition as a single edit (the 'Damerau' in Damerau-Levenshtein)", () => {
    assert.equal(damerauLevenshtein("ab", "ba"), 1);
    assert.equal(damerauLevenshtein("ripken", "rikpen"), 1);
    assert.equal(damerauLevenshtein("martha", "marhta"), 1);
  });
});

describe("buildChecklistIndex", () => {
  test("groups rows under the same normalized name key", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 1, player: "Cal Ripken" }),
      makeRow({ id: 2, player: "Cal Ripken Jr." }),
    ]);
    assert.equal(index.get("cal ripken")?.length, 2);
  });
});

describe("findBestMatch: player_printed fallback", () => {
  test("falls back to player_printed when player finds nothing — a hit via either field counts", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Steve Rogers" })]);
    const card: MatchableCard = {
      player: "Captain America",
      player_printed: "Steve Rogers",
      year: null,
      brand: null,
      card_number: null,
    };
    const match = findBestMatch(card, index);
    assert.equal(match?.id, 1);
  });

  test("does not need player_printed once player already matched", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Steve Rogers" })]);
    const card: MatchableCard = {
      player: "Steve Rogers",
      player_printed: "Someone Else Entirely",
      year: null,
      brand: null,
      card_number: null,
    };
    assert.equal(findBestMatch(card, index)?.id, 1);
  });

  test("stays backward compatible when player_printed is absent entirely", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Steve Rogers" })]);
    const card: MatchableCard = { player: "Steve Rogers", year: null, brand: null, card_number: null };
    assert.equal(findBestMatch(card, index)?.id, 1);
  });
});

describe("findBestMatch: priority and tie-break", () => {
  test("prefers rookie > error > hof > star when several rows match", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 5, player: "Sammy Sosa", category: "star" }),
      makeRow({ id: 2, player: "Sammy Sosa", category: "rookie", notes: "RC" }),
      makeRow({ id: 3, player: "Sammy Sosa", category: "hof" }),
      makeRow({ id: 4, player: "Sammy Sosa", category: "error" }),
    ]);
    const match = findBestMatch(makeCard({ player: "Sammy Sosa" }), index);
    assert.equal(match?.id, 2);
    assert.equal(match?.category, "rookie");
  });

  test("breaks same-category ties by lowest row id", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 10, player: "Ozzie Smith", category: "star" }),
      makeRow({ id: 7, player: "Ozzie Smith", category: "star" }),
      makeRow({ id: 9, player: "Ozzie Smith", category: "star" }),
    ]);
    assert.equal(findBestMatch(makeCard({ player: "Ozzie Smith" }), index)?.id, 7);
  });
});

describe("findBestMatch: card_number permissiveness", () => {
  test("an empty card_number on the card reads as a wildcard against a specific checklist number", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 1, player: "Warren Cromartie", year: 1979, brand: "Topps", card_number: "1" }),
    ]);
    const match = findBestMatch(
      { player: "Warren Cromartie", year: 1979, brand: "Topps", card_number: "" },
      index,
    );
    assert.equal(match?.id, 1);
  });

  test("a specific, mismatched card_number does not match", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 1, player: "Warren Cromartie", year: 1979, brand: "Topps", card_number: "1" }),
    ]);
    const match = findBestMatch(
      { player: "Warren Cromartie", year: 1979, brand: "Topps", card_number: "482" },
      index,
    );
    assert.equal(match, null);
  });
});

describe("findBestMatch: set_name disambiguation", () => {
  test("prefers a row whose set_name matches the card's set_name over a wildcard sibling row when card_number is unknown", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 1, player: "Cal Ripken", year: 1982, brand: "Topps", set_name: null, card_number: "21" }),
      makeRow({
        id: 2,
        player: "Cal Ripken",
        year: 1982,
        brand: "Topps",
        set_name: "Topps Traded",
        card_number: "98T",
      }),
    ]);
    const match = findBestMatch(
      { player: "Cal Ripken", year: 1982, brand: "Topps", set_name: "Topps Traded", card_number: null },
      index,
    );
    assert.equal(match?.id, 2);
  });

  test("an absent set_name on the card never blocks a match against a set_name-specific row", () => {
    const index = buildChecklistIndex([
      makeRow({
        id: 1,
        player: "Cal Ripken",
        year: 1982,
        brand: "Topps",
        set_name: "Topps Traded",
        card_number: "98T",
      }),
    ]);
    const match = findBestMatch({ player: "Cal Ripken", year: 1982, brand: "Topps", card_number: "98T" }, index);
    assert.equal(match?.id, 1);
  });

  test("falls back to normal category/id tie-break when the card provides no set_name at all", () => {
    const index = buildChecklistIndex([
      makeRow({ id: 1, player: "Cal Ripken", year: 1982, brand: "Topps", set_name: null, card_number: "21" }),
      makeRow({
        id: 2,
        player: "Cal Ripken",
        year: 1982,
        brand: "Topps",
        set_name: "Topps Traded",
        card_number: "98T",
      }),
    ]);
    const match = findBestMatch({ player: "Cal Ripken", year: 1982, brand: "Topps", card_number: null }, index);
    assert.equal(match?.id, 1); // no signal to prefer either — lowest id wins, as before
  });
});

describe("resolveChecklistMatch: fuzzy accept/reject boundaries", () => {
  test("distance 1 on a long name auto-matches and is annotated as a NEAR MISS", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Cal Ripken", category: "hof" })]);
    const result = resolveChecklistMatch(makeCard({ player: "Cal Ripkin" }), index); // e -> i misread
    assert.equal(result.match?.row.id, 1);
    assert.deepEqual(result.match?.nearMiss, { cardName: "Cal Ripkin", checklistName: "Cal Ripken" });
    assert.equal(result.possibleNearMiss, null);
  });

  test("distance 1 on a 4-char key does NOT auto-match", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Mays" })]);
    const result = resolveChecklistMatch(makeCard({ player: "Mayo" }), index);
    assert.equal(result.match, null);
    assert.equal(result.possibleNearMiss, null);
  });

  test("distance 2 never auto-matches, but is surfaced as a possible near miss", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Cal Ripken" })]);
    const result = resolveChecklistMatch(makeCard({ player: "Cal Ripped" }), index);
    assert.equal(result.match, null);
    assert.deepEqual(result.possibleNearMiss, {
      cardName: "Cal Ripped",
      checklistName: "Cal Ripken",
      distance: 2,
    });
  });

  test("a plain exact match is never annotated as a near miss", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Cal Ripken" })]);
    const result = resolveChecklistMatch(makeCard({ player: "Cal Ripken" }), index);
    assert.equal(result.match?.row.id, 1);
    assert.equal(result.match?.nearMiss, null);
    assert.equal(result.possibleNearMiss, null);
  });

  test("fuzzy matching still enforces year/brand/card_number — a near-name on the wrong year is not a candidate", () => {
    const index = buildChecklistIndex([makeRow({ id: 1, player: "Cal Ripken", year: 1982 })]);
    const result = resolveChecklistMatch(makeCard({ player: "Cal Ripkin", year: 1999 }), index);
    assert.equal(result.match, null);
    assert.equal(result.possibleNearMiss, null);
  });
});
