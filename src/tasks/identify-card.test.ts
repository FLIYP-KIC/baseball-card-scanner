// Unit tests for the pure grade-parsing/derivation logic in identify-card.ts,
// plus round-trip tests of parseIdentification against realistic model
// output. No network, no database.
// Run: node --import tsx --test src/tasks/identify-card.test.ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  computeStatus,
  deriveConditionProxy,
  parseGradeEstimate,
  parseIdentification,
} from "./identify-card.js";

describe("parseGradeEstimate", () => {
  test("accepts an in-range integer as-is", () => {
    assert.equal(parseGradeEstimate(7), 7);
    assert.equal(parseGradeEstimate(1), 1);
    assert.equal(parseGradeEstimate(10), 10);
  });

  test("accepts a numeric string (tolerance for a model returning a string)", () => {
    assert.equal(parseGradeEstimate("8"), 8);
  });

  test("rounds a non-integer to the nearest whole grade", () => {
    assert.equal(parseGradeEstimate(8.5), 9);
    assert.equal(parseGradeEstimate(8.4), 8);
  });

  test("clamps a value above 10 down to 10 rather than discarding it", () => {
    assert.equal(parseGradeEstimate(11), 10);
  });

  test("clamps a value below 1 up to 1 rather than discarding it", () => {
    assert.equal(parseGradeEstimate(0), 1);
    assert.equal(parseGradeEstimate(-3), 1);
  });

  test("returns null for non-numeric or missing input", () => {
    assert.equal(parseGradeEstimate(undefined), null);
    assert.equal(parseGradeEstimate(null), null);
    assert.equal(parseGradeEstimate("not a number"), null);
    assert.equal(parseGradeEstimate({}), null);
  });
});

describe("deriveConditionProxy", () => {
  test("maps each PSA-scale tier to the matching bucket", () => {
    assert.equal(deriveConditionProxy(1), "poor");
    assert.equal(deriveConditionProxy(4), "poor");
    assert.equal(deriveConditionProxy(5), "good");
    assert.equal(deriveConditionProxy(6), "good");
    assert.equal(deriveConditionProxy(7), "near_mint");
    assert.equal(deriveConditionProxy(8), "near_mint");
    assert.equal(deriveConditionProxy(9), "gem_candidate");
    assert.equal(deriveConditionProxy(10), "gem_candidate");
  });

  test("returns null when there is no grade to derive from", () => {
    assert.equal(deriveConditionProxy(null), null);
  });
});

describe("computeStatus: estimated_grade has zero influence (it isn't even a parameter)", () => {
  test("high confidence, no pairing flag -> pending", () => {
    assert.equal(computeStatus(0.99, false), "pending");
  });

  test("low confidence -> flagged", () => {
    assert.equal(computeStatus(0.5, false), "flagged");
  });

  test("a pairing flag alone -> flagged even at high confidence", () => {
    assert.equal(computeStatus(0.99, true), "flagged");
  });
});

describe("parseIdentification: grade round-trip", () => {
  test("a well-formed response carries the grade through to a derived condition_proxy", () => {
    const raw = JSON.stringify({
      player: "Jim Kaat",
      player_printed: "JIM KAAT",
      team: "St. Louis Cardinals",
      year: 1983,
      brand: "Donruss",
      set_name: null,
      card_number: "343",
      confidence: 0.99,
      estimated_value_usd: 0.5,
      estimated_grade: 7,
      condition_notes: "Light wear on corners, good centering",
      pairing_flag: false,
    });
    const result = parseIdentification(raw);
    assert.equal(result.estimated_grade, 7);
    assert.equal(result.condition_proxy, "near_mint");
  });

  test("a missing grade leaves both estimated_grade and condition_proxy null, not a guessed default", () => {
    const raw = JSON.stringify({
      player: "Some Player",
      confidence: 0.9,
      estimated_value_usd: 1,
      pairing_flag: false,
    });
    const result = parseIdentification(raw);
    assert.equal(result.estimated_grade, null);
    assert.equal(result.condition_proxy, null);
  });

  test("an out-of-range grade from the model is clamped, not discarded", () => {
    const raw = JSON.stringify({
      player: "Some Player",
      confidence: 0.9,
      estimated_value_usd: 1,
      estimated_grade: 15,
      pairing_flag: false,
    });
    const result = parseIdentification(raw);
    assert.equal(result.estimated_grade, 10);
    assert.equal(result.condition_proxy, "gem_candidate");
  });
});
