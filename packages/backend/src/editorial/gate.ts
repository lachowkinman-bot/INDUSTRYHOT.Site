// The one admission gate shared by article analysis and source-eval feedback weights.
// A feedback factor is a bounded downweight only: it can never admit a raw score below the tier threshold.
export const ADMISSION_SCORE_CALLS = 2;

export function boundDownweight(value: number, low = 0.85, high = 1): number {
  return Math.max(low, Math.min(high, value));
}

export function passesAdmissionGate(sum: number, threshold: number, factor = 1): boolean {
  const bounded = Math.min(1, Math.max(0, factor));
  return sum * bounded >= threshold * ADMISSION_SCORE_CALLS;
}
