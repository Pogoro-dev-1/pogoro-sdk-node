// Helpers for code running inside a job that may run as parts.
//
// Pogoro may run a CPU job whose program reads its part as several parts on separate
// machines at once (it decides how many). Every part runs the same command with the
// same inputs, and each one is told which part it is through two environment
// variables, PGR_PART_INDEX (from 0) and PGR_PART_COUNT. When the job runs whole
// on one machine they are not set, and the job is part 0 of 1.
//
//   import { part, myShare } from "pogoro";
//   const [index, count] = part();
//   for (const video of myShare(allVideos.sort())) { ... }
//
// A job that does not install this package can read the two variables itself,
// with defaults 0 and 1.
import { processEnv } from "./platform.js";

export const PART_INDEX_ENV = "PGR_PART_INDEX";
export const PART_COUNT_ENV = "PGR_PART_COUNT";

const whole = (v) => {
  const s = String(v ?? "").trim();
  return /^[+-]?\d+$/.test(s) ? Number(s) : NaN;
};

/**
 * `[index, count]` of this part: `[0, 1]` when the job is not split. A value that
 * is missing or does not make sense counts as not split.
 */
export function part(env = processEnv()) {
  const index = whole(env[PART_INDEX_ENV]), count = whole(env[PART_COUNT_ENV]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count)) return [0, 1];
  if (count < 1 || index < 0 || index >= count) return [0, 1];
  return [index, count];
}

/**
 * `[start, end)` of part `index` of `count` over `total` items: consecutive
 * slices whose sizes differ by at most one, the larger ones first.
 */
export function shareBounds(total, index, count) {
  if (!(Number.isInteger(index) && Number.isInteger(count)) || count < 1 || index < 0 || index >= count) {
    throw new RangeError(`part ${index} of ${count} does not exist`);
  }
  const n = Math.max(0, Math.trunc(total));
  const size = Math.floor(n / count), extra = n % count;
  const start = index * size + Math.min(index, extra);
  return [start, start + size + (index < extra ? 1 : 0)];
}

/**
 * This part's consecutive slice of `items`. Every part must see the same items in
 * the same order (sort file lists first); together the parts cover each item
 * exactly once. Not split: every item. `index` and `count` override `part()`, for
 * tests.
 */
export function myShare(items, { index, count } = {}) {
  const seq = Array.from(items);
  if (index == null || count == null) {
    const [i, n] = part();
    index ??= i;
    count ??= n;
  }
  const [start, end] = shareBounds(seq.length, index, count);
  return seq.slice(start, end);
}
