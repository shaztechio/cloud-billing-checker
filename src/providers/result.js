/**
 * Standardized account billing check result factory.
 */

export function makeResult(overrides = {}) {
  return {
    id: "",
    provider: "",
    category: "",
    name: "",
    group: null,
    mtdCost: 0,
    yesterdayCost: null,
    fixedMonthlyCost: 0,
    breakdown: {},
    currency: "USD",
    budgetUsd: null,
    notes: [],
    error: null,
    skipped: false,
    ...overrides,
  };
}
