// Trial metrics for --trials k:
//   Avg@k = average pass rate across k trials (mean of binary outcomes)
//   Pass@k = whether at least one of k trials passes (1/0 per case; averaged globally)
//   Pass^k = whether all k trials pass (strict consistency; averaged globally)

export interface TrialMetrics {
  trials: number;
  passed: number;
  avgAtK: number;
  passAtK: number;
  passPowK: number;
}

export function computeTrialMetrics(passFlags: readonly boolean[], plannedK = passFlags.length): TrialMetrics {
  const trials = Math.max(1, Math.trunc(plannedK || 1));
  const passed = passFlags.filter(Boolean).length;
  return {
    trials,
    passed,
    avgAtK: passed / trials,
    passAtK: passed > 0 ? 1 : 0,
    passPowK: passed === trials ? 1 : 0,
  };
}

export function aggregateTrialMetrics(list: readonly TrialMetrics[]): { avgAtK: number; passAtK: number; passPowK: number } {
  if (!list.length) return { avgAtK: 0, passAtK: 0, passPowK: 0 };
  const counts = { avgAtK: 0, passAtK: 0, passPowK: 0 };
  for (const item of list) {
    counts.avgAtK += item.avgAtK;
    counts.passAtK += item.passAtK;
    counts.passPowK += item.passPowK;
  }
  return {
    avgAtK: counts.avgAtK / list.length,
    passAtK: counts.passAtK / list.length,
    passPowK: counts.passPowK / list.length,
  };
}

export function formatMetric(value: number): string {
  return value.toFixed(2);
}
