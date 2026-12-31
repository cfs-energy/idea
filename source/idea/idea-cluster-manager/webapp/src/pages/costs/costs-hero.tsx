// The Costs hero: the period so far, where it is heading and what it compares with, beside the
// burn line (spend so far, the pace to the period's end, last period's ghost and the budget).
// shortcut: the burn line is drawn here, not in src/ui charts, because the kit's line chart has no
// labelled markers (forecast end, budget crossing); promote it to the kit when a second page needs it.
import {KeyboardEvent, ReactNode, useLayoutEffect, useRef, useState} from 'react';
import {niceTicks, usePhone} from '../../ui';
import {axisMoney, money} from '../reporting/reporting-format';
import {ChartPanel} from '../reporting/costs-ui';
import {dayRange, shortDay} from './costs-data';

export interface BurnLine {
    days: string[];
    /** cumulative spend on billed days; null after billed_through */
    billed: (number | null)[];
    /** cumulative with the estimates for days not billed yet; null outside them */
    estimate: (number | null)[];
    /** the pace from the last known day to the period's end; null before it */
    forecast: (number | null)[];
    /** the previous period, day for day */
    ghost?: (number | null)[];
    ghostLabel?: string;
    /** the comparison period's first day: the readout names the ghost's own days ("Nov 1–5"), not the whole window */
    ghostStart?: string;
    budget?: number | null;
    budgetLabel?: string;
    billedThrough?: string | null;
    /** first day the line reaches the budget */
    crossing?: string | null;
    /** every figure is a list-price estimate: no line is drawn as billed */
    estimateOnly?: boolean;
}

function useWidth() {
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(560);
    useLayoutEffect(() => {
        const node = ref.current;
        if (!node) return;
        if (node.clientWidth > 0) setWidth(node.clientWidth);
        const observer = new ResizeObserver(entries => {
            const next = Math.round(entries[0]?.contentRect.width ?? 0);
            if (next > 0) setWidth(next);
        });
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    return [ref, width] as const;
}

const path = (points: ({x: number; y: number} | null)[]) => points.map((point, i) => point == null ? '' : `${i === 0 || points[i - 1] == null ? 'M' : 'L'}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');

/**
 * The budget label sits at the left end of its line, where spend is still low, so the burn line and the forecast end
 * never run through it. Above the line unless that is within a text row of the "billed through" marker (or the top).
 */
export function budgetLabelY(lineY: number, top: number, marker: boolean) {
    return lineY - 6 < top + (marker ? 14 : 4) ? lineY + 14 : lineY - 6;
}

/** Where the budget label starts: the left end, unless the "billed through" line would run through it there (a phone
 * plot is short, so Dec 13 of 31 sits under "Budgets $90.8K"); then the right end, anchored to the plot's edge. */
export function budgetLabelX(left: number, right: number, text: string, markerX: number | null): {x: number; anchor: 'start' | 'end'} {
    const width = text.length * 6.7; // 11px mono
    return markerX != null && markerX > left && markerX < left + 4 + width + 6 ? {x: right - 4, anchor: 'end'} : {x: left + 4, anchor: 'start'};
}

export function BurnChart({line, currency, label}: {line: BurnLine; currency: string; label: string}) {
    const phone = usePhone();
    const [wrap, width] = useWidth();
    const [active, setActive] = useState<number | null>(null);
    const {days, billed, estimate, forecast, ghost, budget} = line;
    // a phone chart stays short so the briefing stays above the fold; a wide one fills the hero beside its budget summary
    const height = phone ? 168 : width < 760 ? 208 : 320;
    const values = [...billed, ...estimate, ...forecast, ...(ghost ?? []), budget ?? null].filter((value): value is number => value != null && Number.isFinite(value));
    // four steps keep the line in the upper part of the plot ($54K on a $60K axis, not a $100K one)
    const ticks = niceTicks(0, Math.max(1, ...values) * 1.05, phone ? 3 : 4);
    const top = ticks[ticks.length - 1];
    const tickLabels = ticks.map(tick => axisMoney(tick, currency));
    const lastKnown = Math.max(billed.findLastIndex(value => value != null), estimate.findLastIndex(value => value != null));
    const endValue = forecast.at(-1) ?? (lastKnown >= 0 ? estimate[lastKnown] ?? billed[lastKnown] : null);
    const endLabel = endValue != null && forecast.some(value => value != null) ? money(endValue, currency) : null;
    const margin = {top: 22, right: endLabel ? Math.max(48, endLabel.length * 7.4 + 10) : 12, bottom: 24, left: 10 + 7 * Math.max(...tickLabels.map(text => text.length))};
    const plotW = Math.max(60, width - margin.left - margin.right), plotH = height - margin.top - margin.bottom;
    const x = (i: number) => margin.left + (days.length < 2 ? plotW / 2 : i / (days.length - 1) * plotW);
    const y = (value: number) => margin.top + plotH - value / top * plotH;
    const points = (series: (number | null)[]) => series.map((value, i) => value == null ? null : {x: x(i), y: y(value)});
    const billedIndex = line.billedThrough ? days.findLastIndex(day => day <= line.billedThrough!) : -1;
    // an estimate-only report has billed nothing: no "billed through" marker to contradict it
    const markerX = !line.estimateOnly && billedIndex >= 0 && billedIndex < days.length - 1 ? (x(billedIndex) + x(billedIndex + 1)) / 2 : null;
    const crossingIndex = line.crossing ? days.indexOf(line.crossing) : -1;
    const tickCount = phone ? 3 : 5;
    // the last label ends at the axis end, so it needs a whole label width plus half of the one before it ("Dec 24Dec 31")
    const xTicks = Array.from(new Set(Array.from({length: tickCount}, (_, i) => Math.round(i * (days.length - 1) / (tickCount - 1)))))
        .filter((tick, i, all) => i !== all.length - 2 || x(all[i + 1]) - x(tick) >= 72);
    const shown = active ?? Math.max(0, lastKnown);
    const read = (i: number) => {
        const value = billed[i] ?? estimate[i] ?? forecast[i];
        const kind = billed[i] != null ? (line.estimateOnly ? 'estimate' : 'billed') : estimate[i] != null ? 'incl. estimates' : 'at this pace';
        const ghostName = line.ghostStart ? dayRange(line.ghostStart, new Date(Date.parse(`${line.ghostStart}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10)) : line.ghostLabel ?? 'before';
        return `${shortDay(days[i])} · ${value == null ? 'no spend recorded' : `${billed[i] == null || line.estimateOnly ? '≈ ' : ''}${money(value, currency)} ${kind}`}${ghost?.[i] != null ? ` · ${ghostName} ${money(ghost[i], currency)}` : ''}`;
    };
    const onKey = (event: KeyboardEvent) => {
        const next = {ArrowRight: shown + 1, ArrowLeft: shown - 1, Home: 0, End: days.length - 1}[event.key];
        if (next == null) return;
        event.preventDefault();
        setActive(Math.max(0, Math.min(days.length - 1, next)));
    };
    const legend: {label: string; kind: string}[] = [
        {label: line.estimateOnly ? 'Estimate' : 'Billed', kind: line.estimateOnly ? 'estimate' : 'billed'},
        ...(!line.estimateOnly && estimate.some(value => value != null) ? [{label: 'Not billed yet', kind: 'estimate'}] : []),
        ...(forecast.some(value => value != null) ? [{label: 'At this pace', kind: 'forecast'}] : []),
        ...(ghost?.some(value => value != null) ? [{label: line.ghostLabel ?? 'Before', kind: 'ghost'}] : []),
        // where the pace line crosses the budget is said here, not over the lines, where a narrow chart has no room for it
        ...(budget ? [{label: `${line.budgetLabel ?? 'Budget'}${crossingIndex >= 0 ? `, reached around ${shortDay(days[crossingIndex])} at this pace` : ''}`, kind: 'budget'}] : [])
    ];
    return <div className="costs-burn" ref={wrap}>
        <div className="costs-burn__readout mono" aria-live="polite">{days.length ? read(shown) : ''}</div>
        <svg width={width} height={height} className="costs-burn__svg" role="img" aria-label={label} tabIndex={0} onKeyDown={onKey}
            onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
            {ticks.map((tick, i) => <g key={tick}>
                <line x1={margin.left} x2={margin.left + plotW} y1={y(tick)} y2={y(tick)} className="ui-chart__grid"/>
                <text x={margin.left - 8} y={y(tick) + 4} textAnchor="end" className="ui-chart__tick">{tickLabels[i]}</text>
            </g>)}
            {xTicks.map(i => <text key={i} x={x(i)} y={height - 6} textAnchor={i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'} className="ui-chart__tick">{shortDay(days[i])}</text>)}
            {ghost && <path d={path(points(ghost))} className="costs-burn__ghost"/>}
            {budget ? <g>
                <line x1={margin.left} x2={margin.left + plotW} y1={y(budget)} y2={y(budget)} className="costs-burn__budget"/>
            </g> : null}
            {markerX != null && <g>
                <line x1={markerX} x2={markerX} y1={margin.top - 4} y2={margin.top + plotH} className="ui-chart__billed"/>
                <text x={markerX} y={margin.top - 10} textAnchor={markerX > margin.left + plotW * 0.7 ? 'end' : 'start'} dx={markerX > margin.left + plotW * 0.7 ? -4 : 4} className="costs-burn__marker">billed through {shortDay(line.billedThrough!)}</text>
            </g>}
            {budget ? (() => {
                const text = `${line.budgetLabel ?? 'Budget'} ${axisMoney(budget, currency)}`;
                const at = budgetLabelX(margin.left, margin.left + plotW, text, markerX);
                return <text x={at.x} textAnchor={at.anchor} y={budgetLabelY(y(budget), margin.top, markerX != null)} className="costs-burn__label">{text}</text>;
            })() : null}
            <path d={path(points(forecast))} className="costs-burn__forecast"/>
            <path d={path(points(estimate))} className="costs-burn__estimate"/>
            <path d={path(points(billed))} className={line.estimateOnly ? 'costs-burn__estimate' : 'costs-burn__billed'}/>
            {endLabel && endValue != null && <text x={x(days.length - 1) + 6} y={y(endValue) + 4} className="costs-burn__end" data-testid="burn-end">{endLabel}</text>}
            {crossingIndex >= 0 && budget ? <g>
                <circle cx={x(crossingIndex)} cy={y(budget)} r={4} className="costs-burn__crossing"/>
            </g> : null}
            {active != null && <g>
                <line x1={x(active)} x2={x(active)} y1={margin.top} y2={margin.top + plotH} className="costs-burn__cursor"/>
                {[billed[active] ?? estimate[active] ?? forecast[active], ghost?.[active]].map((value, i) => value == null ? null
                    : <circle key={i} cx={x(active)} cy={y(value)} r={i ? 3 : 4} className={i ? 'costs-burn__dot--ghost' : 'costs-burn__dot'}/>)}
            </g>}
            {days.map((_, i) => <rect key={i} x={i === 0 ? margin.left : (x(i - 1) + x(i)) / 2} y={margin.top} height={plotH}
                width={Math.max(1, (i === days.length - 1 ? x(i) : (x(i) + x(i + 1)) / 2) - (i === 0 ? margin.left : (x(i - 1) + x(i)) / 2))}
                fill="transparent" onMouseEnter={() => setActive(i)}/>)}
        </svg>
        <ul className="ui-chart__legend costs-burn__legend" aria-label="Legend">
            {legend.map(entry => <li key={entry.label}><span className={`costs-burn__key costs-burn__key--${entry.kind}`}/>{entry.label}</li>)}
        </ul>
    </div>;
}

/** The hero: one figure that says what it is, the lines that qualify it, and the burn line. */
export function SpendHero({title, figure, figureLabel, lines, line, currency, children, loading, chartSpace = true}: {
    title: string; figure: ReactNode; figureLabel: string; lines: ReactNode[]; line?: BurnLine; currency: string; children?: ReactNode; loading?: boolean;
    /** keep the chart's room while it loads; false collapses it when there is nothing to draw */
    chartSpace?: boolean;
}) {
    const data = line ? {columns: ['Date', 'Billed so far', 'With estimates', 'At this pace', ...(line.ghost ? [line.ghostLabel ?? 'Before'] : [])],
        rows: line.days.map((day, i) => [day, line.billed[i], line.estimate[i], line.forecast[i], ...(line.ghost ? [line.ghost[i]] : [])]),
        format: (value: number) => money(value, currency)} : {columns: [], rows: []};
    return <ChartPanel title={title} className="costs-hero" data={data} filename="spend-so-far.csv">
        <div className="costs-hero__body">
            <div className="costs-hero__lead">
                <div className="costs-hero__figure mono" aria-label={figureLabel}>{loading ? <span className="costs-skeleton costs-skeleton--figure"/> : figure}</div>
                <ul className="costs-hero__lines">{lines.filter(Boolean).map((entry, i) => <li key={i}>{entry}</li>)}</ul>
                {children}
            </div>
            {line && line.days.length > 0 ? <div className="costs-hero__chart"><BurnChart line={line} currency={currency} label={`${title}: ${figureLabel}`}/></div>
                : chartSpace ? <div className="costs-hero__chart costs-hero__chart--empty" aria-hidden="true"/> : null}
        </div>
    </ChartPanel>;
}
