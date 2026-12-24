// Pure chart math, kept apart so it can be tested without rendering.
export type ChartX = Date | string | number;

export const xKey = (x: ChartX): string | number => x instanceof Date ? x.getTime() : x;

/** Round tick values covering [min, max], about `count` of them. */
export function niceTicks(min: number, max: number, count = 5): number[] {
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
    if (min === max) max = min === 0 ? 1 : min + Math.abs(min);
    const raw = (max - min) / Math.max(1, count - 1);
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map(m => m * power).find(s => s >= raw) ?? raw;
    const start = Math.floor(min / step) * step, end = Math.ceil(max / step) * step;
    const ticks: number[] = [];
    for (let v = start; v <= end + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
    return ticks;
}

/** X values in display order: categorical keeps first appearance (or the given domain), the rest sort ascending. */
export function xValues(series: ReadonlyArray<{data: ReadonlyArray<{x: ChartX}>}>, categorical: boolean, domain?: ReadonlyArray<ChartX>): ChartX[] {
    if (categorical && domain) return [...domain];
    const seen = new Map<string | number, ChartX>();
    for (const s of series) for (const point of s.data) if (!seen.has(xKey(point.x))) seen.set(xKey(point.x), point.x);
    const values = [...seen.values()];
    return categorical ? values : values.sort((a, b) => (xKey(a) as number) - (xKey(b) as number));
}

/** True when x is after the last billed day: those points are drawn hatched at 35%. */
export const isPending = (x: ChartX, billedThrough?: ChartX) => billedThrough != null && xKey(x) > xKey(billedThrough);

/** Every n-th label so neighbours are at least `minGap` px apart. */
export const labelStride = (count: number, width: number, minGap = 64) => Math.max(1, Math.ceil(count / Math.max(1, Math.floor(width / minGap))));

/** Stacked totals per x index for the given series values (missing = 0): positives stack up, negatives (sign -1) down. */
export function stackTotals(values: (number | null)[][], sign: 1 | -1 = 1): number[] {
    const totals: number[] = [];
    values.forEach(row => row.forEach((value, index) => totals[index] = (totals[index] ?? 0) + (sign > 0 ? Math.max(0, value ?? 0) : Math.min(0, value ?? 0))));
    return totals;
}
