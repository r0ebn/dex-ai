/**
 * Numeric aggregates that must survive dirty input.
 *
 * Provider data arrives from outside, so a percentage change can be missing, `NaN`, infinite or a
 * non-numeric string. These helpers keep only values that are real numbers and say so by returning
 * `null` when nothing valid is left, instead of pretending a missing value is zero.
 */

/**
 * Numbers that are usable as a data point.
 *
 * SQLite REAL affinity stores `null` for SQL NULL, `Infinity` for an overflowing literal and leaves
 * non-numeric text as text, so both numbers and numeric strings are accepted here and everything
 * that does not survive `Number.isFinite` is dropped.
 */
export function finiteNumbers(values: readonly unknown[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    let n = Number.NaN;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/**
 * Median of the finite values, or `null` when none is valid.
 *
 * The median is chosen over the mean so one token that gained 983,458% cannot speak for the whole
 * sample. An even count averages the two middle values; no value is invented or zero-filled.
 */
export function medianOfFinite(values: readonly unknown[]): number | null {
  const nums = finiteNumbers(values);
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return nums[mid] as number;
  // Halves first so two very large values cannot overflow into Infinity.
  return (nums[mid - 1] as number) / 2 + (nums[mid] as number) / 2;
}
