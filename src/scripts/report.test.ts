// Unit tests for report.ts's pure decision/display functions. The specific
// invariant under test: estimated_grade is a display-only field and must
// never influence categorization or gating — only estimated_value and
// checklist_match/checklist_category may. No network, no database.
// Run: node --import tsx --test src/scripts/report.test.ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { displayCategory, gradeLabel, passesValueGate, type ReportRow } from "./report.js";

function makeRow(overrides: Partial<ReportRow> = {}): ReportRow {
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
    checklist_match: false,
    checklist_category: null,
    pairing_flag: false,
    status: "pending",
    condition_notes: null,
    ...overrides,
  };
}

describe("passesValueGate: estimated_grade has zero influence", () => {
  test("a low value stays below the gate regardless of a high grade estimate", () => {
    assert.equal(passesValueGate(makeRow({ estimated_value: "1", estimated_grade: 10 })), false);
  });

  test("a value clearing the gate passes regardless of a low grade estimate", () => {
    assert.equal(passesValueGate(makeRow({ estimated_value: "50", estimated_grade: 1 })), true);
  });

  test("two otherwise-identical rows differing ONLY in grade produce the identical gate result", () => {
    const low = makeRow({ estimated_value: "3", estimated_grade: 1 });
    const high = makeRow({ estimated_value: "3", estimated_grade: 10 });
    assert.equal(passesValueGate(low), passesValueGate(high));
  });

  test("a null grade changes nothing either", () => {
    const withGrade = makeRow({ estimated_value: "12", estimated_grade: 8 });
    const withoutGrade = makeRow({ estimated_value: "12", estimated_grade: null });
    assert.equal(passesValueGate(withGrade), passesValueGate(withoutGrade));
  });
});

describe("displayCategory: estimated_grade has zero influence", () => {
  test("a checklist hit's category is unchanged across the full grade range", () => {
    const low = makeRow({ checklist_match: true, checklist_category: "hof", estimated_grade: 1 });
    const high = makeRow({ checklist_match: true, checklist_category: "hof", estimated_grade: 10 });
    assert.equal(displayCategory(low), "hof");
    assert.equal(displayCategory(high), "hof");
  });

  test("a non-checklist-hit card shows 'value' regardless of grade", () => {
    const low = makeRow({ checklist_match: false, estimated_grade: 1 });
    const high = makeRow({ checklist_match: false, estimated_grade: 10 });
    assert.equal(displayCategory(low), "value");
    assert.equal(displayCategory(high), "value");
  });
});

describe("gradeLabel: never borrows PSA's name or authority", () => {
  test("includes a word-level qualifier, not just a symbol", () => {
    const label = gradeLabel(makeRow({ estimated_grade: 7 }));
    assert.match(label, /est/i);
  });

  test("never mentions PSA by name", () => {
    const label = gradeLabel(makeRow({ estimated_grade: 7 }));
    assert.doesNotMatch(label, /PSA/i);
  });

  test("returns empty string when there is no grade", () => {
    assert.equal(gradeLabel(makeRow({ estimated_grade: null })), "");
  });
});
