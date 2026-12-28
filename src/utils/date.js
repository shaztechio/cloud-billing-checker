/**
 * UTC-safe date utilities for billing period calculations.
 */

function formatDateParts(year, month, day) {
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return { year, month, day, iso: `${year}-${mm}-${dd}` };
}

export function parseIsoDate(str) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str).trim());
  if (!match) {
    throw new Error(`invalid --date '${str}' (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new Error(`invalid --date '${str}' (calendar date does not exist)`);
  }
  return formatDateParts(year, month, day);
}

export function todayUtcDate() {
  const now = new Date();
  return formatDateParts(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
}

export function yesterdayOf(dateObj) {
  const d = new Date(Date.UTC(dateObj.year, dateObj.month - 1, dateObj.day - 1));
  return formatDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function monthStartOf(dateObj) {
  return formatDateParts(dateObj.year, dateObj.month, 1);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
