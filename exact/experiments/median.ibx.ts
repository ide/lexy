import type { In, f64 } from '@ibex/prelude';
import { certify, u32 } from '@ibex/prelude';

export function median(sorted: In<Float64Array>): f64 {
  certify('no-alloc', 'no-trap', 'terminates');
  const n = sorted.length;
  const mid = n >>> 1;
  if (mid >= u32(sorted.length)) {
    return 0.0;
  }
  if (mid === 0 || (n & 1) === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2.0;
}

export function testMedian(): boolean {
  const single = new Float64Array(1);
  single[0] = 9.0;
  const pair = new Float64Array(2);
  pair[0] = 1.5;
  pair[1] = 4.0;
  const odd = new Float64Array(3);
  odd[0] = 1.0;
  odd[1] = 2.5;
  odd[2] = 5.0;
  return median(single) === 9.0 && median(pair) === 2.75 && median(odd) === 2.5;
}
