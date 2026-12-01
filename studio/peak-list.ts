// A recording's waveform peaks as the service sends them: up to a few hundred numbers in 0…1.
// One loop checks the whole list. A zod schema per number costs a parse step for every peak,
// which over an episode's 30,000+ peaks was most of an open's longest turn on a phone.
import {z} from 'zod';

const isPeak = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 1;
// An indexed loop, so a hole (which `every` skips) is refused as the old per-number schema refused it.
function allPeaks(list: unknown[]) {
  for (let i = 0; i < list.length; i++) if (!isPeak(list[i])) return false;
  return true;
}

/** A list of `min`…`max` peaks, each a number in 0…1 (so never NaN or infinite). */
export function peakList(min: number, max: number) {
  return z.custom<number[]>(
    value => Array.isArray(value) && value.length >= min && value.length <= max && allPeaks(value),
    {message: `Expected ${min === max ? max : `${min} to ${max}`} waveform peaks between 0 and 1.`},
  );
}
