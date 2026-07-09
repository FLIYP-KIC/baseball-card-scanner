// Shared pipeline thresholds. One definition so the report, the Sheets
// export, and anything else that gates on value can never drift apart.

// A card "passes" the value gate when its estimated RAW (ungraded) value is
// at or above this, in USD. Estimates come from the vision pass and are a
// triage signal only — Phase 2 (SportsCardsPro) is the pricing source of record.
export const VALUE_GATE_USD = 5;
