// Unit tests for export-to-sheet.ts's pure decision functions. The specific
// invariant under test: estimated_grade is a display-only field and must
// never influence gating — only estimated_value and checklist_match may.
// No network, no Sheets API, no database.
// Run: node --import tsx --test src/scripts/export-to-sheet.test.ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { isSetAside, overValueGate, type CardRow } from "./export-to-sheet.js";

function makeRow(overrides: Partial<CardRow> = {}): CardRow {
  return {
    id: 1,
    image_front_url: null,
    player: null,
    player_printed: null,
    team: null,
    year: null,
    brand: null,
    set_name: null,
    card_number: null,
    confidence: null,
    estimated_value: null,
    estimated_grade: null,
    condition_proxy: null,
    condition_notes: null,
    checklist_match: false,
    checklist_category: null,
    pairing_flag: false,
    status: "pending",
    ...overrides,
  };
}

describe("overValueGate: estimated_grade has zero influence", () => {
  test("a low value stays below the gate regardless of a high grade estimate", () => {
    assert.equal(overValueGate(makeRow({ estimated_value: "1", estimated_grade: 10 })), false);
  });

  test("a value clearing the gate passes regardless of a low grade estimate", () => {
    assert.equal(overValueGate(makeRow({ estimated_value: "50", estimated_grade: 1 })), true);
  });

  test("two otherwise-identical rows differing ONLY in grade produce the identical gate result", () => {
    const low = makeRow({ estimated_value: "3", estimated_grade: 1 });
    const high = makeRow({ estimated_value: "3", estimated_grade: 10 });
    assert.equal(overValueGate(low), overValueGate(high));
  });
});

describe("isSetAside: estimated_grade has zero influence", () => {
  test("a checklist hit is set aside even at the lowest possible grade estimate", () => {
    assert.equal(isSetAside(makeRow({ checklist_match: true, estimated_grade: 1 })), true);
  });

  test("a non-hit card below the value gate is never set aside no matter how high the grade estimate is", () => {
    assert.equal(
      isSetAside(makeRow({ checklist_match: false, estimated_value: "0.5", estimated_grade: 10 })),
      false,
    );
  });
});
