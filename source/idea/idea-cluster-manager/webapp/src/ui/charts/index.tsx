// Own SVG charts: line, stacked area, bar (grouped, stacked, horizontal) and pie/donut. Same series and
// formatter props as the Cloudscape charts the pages use. Every chart has a legend, a tooltip that
// follows hover and keyboard focus (one tab stop, arrows move between points), and a visually hidden
// data table. billedThrough draws days after it hatched at 35% with a dashed plasma marker (DESIGN.md).
import React, {ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {cx, fire, NonCancelableEventHandler} from '../core';
import {Spinner, StatusIndicator} from '../feedback';
import {Button} from '../actions';
import {ChartX, isPending, labelStride, niceTicks, stackTotals, xKey, xValues} from './scale';

export * from './scale';

const SERIES_VARS = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5', '--series-6', '--series-7'];
export const seriesColor = (index: number) => `var(${SERIES_VARS[index % SERIES_VARS.length]})`;

export interface ChartDatum<X extends ChartX = ChartX> {x: X; y: number | null}
export interface ChartSeries<X extends ChartX = ChartX> {
    title: string;
    type?: 'line' | 'area' | 'bar';
    color?: string;
    data: ReadonlyArray<ChartDatum<X>>;
    valueFormatter?: (y: number, x: X) => string;
}

interface ChartStatus {
    statusType?: 'loading' | 'error' | 'finished';
    empty?: ReactNode;
    loadingText?: string;
    errorText?: string;
    recoveryText?: string;
    onRecoveryClick?: NonCancelableEventHandler;
    ariaLabel?: string;
    ariaLabelledby?: string;
    ariaDescription?: string;
    hideLegend?: boolean;
    legendTitle?: string;
    height?: number;
    i18nStrings?: unknown;
}

export interface CartesianChartProps<X extends ChartX = ChartX> extends ChartStatus {
    series: ReadonlyArray<ChartSeries<X>>;
    xScaleType?: 'time' | 'categorical' | 'linear';
    yScaleType?: 'linear' | 'log';
    xDomain?: ReadonlyArray<X>;
    yDomain?: ReadonlyArray<number>;
    xTitle?: string;
    yTitle?: string;
    xTickFormatter?: (x: X) => string;
    yTickFormatter?: (y: number) => string;
    detailPopoverSeriesContent?: (data: {series: ChartSeries<X>; x: X; y: number}) => {key: ReactNode; value: ReactNode};
    detailTotalFormatter?: (total: number) => string;
    stackedBars?: boolean;
    horizontalBars?: boolean;
    /** new: last day Cost Explorer has billed; later points are pending */
    billedThrough?: X;
    billedThroughLabel?: string;
    /** new: drill-down from a point or bar (Enter on the focused point) */
    onItemClick?: NonCancelableEventHandler<{x: X}>;
    /** new: dashed value lines across the plot, such as a budget or a forecast, named in the legend; the axis grows to show them */
    markers?: ReadonlyArray<ChartMarker>;
    /** new: one series drawn as a level tick over each x, never stacked (a day's billed total over its estimated rows); in the legend, tooltip and table */
    overlay?: ChartSeries<X>;
}

export interface ChartMarker {
    value: number;
    title: string;
    /** plasma for a forecast or budget crossing (DESIGN.md), warn or danger for a limit, muted for a reference */
    tone?: 'plasma' | 'warn' | 'danger' | 'muted';
}
const MARKER_COLORS = {plasma: 'var(--plasma-mark)', warn: 'var(--warn)', danger: 'var(--danger-line)', muted: 'var(--text-3)'};

const fmtX = (x: ChartX, formatter?: (x: any) => string) => formatter ? formatter(x) : x instanceof Date ? x.toISOString().slice(0, 10) : String(x);
const fmtY = (y: number, s?: ChartSeries<any>, x?: ChartX, axis?: (y: number) => string) => s?.valueFormatter ? s.valueFormatter(y, x) : axis ? axis(y) : y.toLocaleString();

function useWidth(initial = 640) {
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(initial);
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

function StatusBlock({props, height}: {props: ChartStatus; height: number}) {
    if (props.statusType === 'loading') return <div className="ui-chart__state" style={{minHeight: height}}><Spinner/> {props.loadingText ?? 'Loading chart'}</div>;
    if (props.statusType === 'error') return <div className="ui-chart__state" style={{minHeight: height}}>
        <StatusIndicator type="error">{props.errorText ?? 'The chart could not be loaded'}</StatusIndicator>
        {props.onRecoveryClick && <Button variant="inline-link" onClick={() => fire(props.onRecoveryClick, {})}>{props.recoveryText ?? 'Retry'}</Button>}
    </div>;
    return <div className="ui-chart__state" style={{minHeight: height}}>{props.empty ?? 'No data'}</div>;
}

interface LegendEntry {title: string; color: string; kind?: 'swatch' | 'line' | 'marker' | 'hatch'}
const Legend = ({entries, title}: {entries: LegendEntry[]; title?: string}) => entries.length === 0 ? null
    : <ul className="ui-chart__legend" aria-label={title ?? 'Legend'}>
        {entries.map(entry => <li key={entry.title}><span className={cx('ui-chart__swatch', entry.kind && `ui-chart__swatch--${entry.kind}`)} style={{'--swatch': entry.color} as React.CSSProperties}/>{entry.title}</li>)}
    </ul>;

function Hatch({id}: {id: string}) {
    return <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <line x1="0" y1="0" x2="0" y2="6" style={{stroke: 'var(--chart-hatch)'}} strokeWidth="1.5" opacity="0.6"/>
    </pattern>;
}

/** Roving focus over a set of hit targets: one tab stop, arrows/Home/End move, Enter activates. */
function useRoving(count: number, onActivate?: (index: number) => void) {
    const [active, setActive] = useState<number | null>(null);
    const [stop, setStop] = useState(0);
    const nodes = useRef<(SVGElement | null)[]>([]);
    const focus = (index: number) => {
        setStop(index);
        nodes.current[index]?.focus();
    };
    const props = (index: number) => ({
        ref: (node: SVGElement | null) => {
            nodes.current[index] = node;
        },
        tabIndex: index === stop ? 0 : -1,
        onFocus: () => {
            setActive(index);
            setStop(index);
        },
        onBlur: () => setActive(null),
        onMouseEnter: () => setActive(index),
        onMouseLeave: () => setActive(null),
        onClick: () => onActivate?.(index),
        onKeyDown: (event: React.KeyboardEvent) => {
            const next = {ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1, Home: 0, End: count - 1}[event.key];
            if (next != null) {
                event.preventDefault();
                focus(Math.max(0, Math.min(count - 1, next)));
            } else if ((event.key === 'Enter' || event.key === ' ') && onActivate) {
                event.preventDefault();
                onActivate(index);
            }
        }
    });
    return {active, props};
}

function DataTable({caption, head, rows}: {caption?: string; head: string[]; rows: string[][]}) {
    // the wrapper holds the 1px box: a table grows to its content whatever width it is given
    return <div className="ui-sr-only"><table>
        {caption && <caption>{caption}</caption>}
        <thead><tr>{head.map(cell => <th key={cell} scope="col">{cell}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}><th scope="row">{row[0]}</th>{row.slice(1).map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
    </table></div>;
}

type Kind = 'line' | 'area' | 'bar';

function Cartesian<X extends ChartX>({kind, ...props}: CartesianChartProps<X> & {kind: Kind}) {
    const {series, xScaleType = kind === 'bar' ? 'categorical' : 'time', xDomain, yDomain, xTitle, yTitle, xTickFormatter, yTickFormatter, detailPopoverSeriesContent,
        detailTotalFormatter, stackedBars, horizontalBars, billedThrough, billedThroughLabel, onItemClick, markers = [], overlay, hideLegend, height = 240, ariaLabel, ariaDescription, legendTitle} = props;
    const [wrap, width] = useWidth();
    const uid = useId().replace(/:/g, '');
    const stacked = kind === 'area' || (kind === 'bar' && !!stackedBars);
    const banded = kind === 'bar' || xScaleType === 'categorical';
    const xs = useMemo(() => xValues(series, xScaleType === 'categorical', xDomain as ReadonlyArray<ChartX> | undefined), [series, xScaleType, xDomain]) as X[];
    // values[s][i]: series s at x index i
    const values = useMemo(() => series.map(s => {
        const byX = new Map(s.data.map(point => [xKey(point.x), point.y]));
        return xs.map(x => byX.get(xKey(x)) ?? null);
    }), [series, xs]);
    // a stack grows up from 0 with its positive values and down with its negative ones (an adjustment, a refund)
    const totals = stackTotals(values), lows = stackTotals(values, -1);
    const overlayValues = useMemo(() => {
        const byX = new Map((overlay?.data ?? []).map(point => [xKey(point.x), point.y]));
        return xs.map(x => byX.get(xKey(x)) ?? null);
    }, [overlay, xs]);
    const hasData = series.some(s => s.data.length > 0);
    const roving = useRoving(xs.length, onItemClick ? index => fire(onItemClick, {x: xs[index]}) : undefined);
    if (props.statusType === 'loading' || props.statusType === 'error' || !hasData) return <div className="ui-chart"><StatusBlock props={props} height={height}/></div>;

    const flat = values.flat().filter((v): v is number => v != null);
    const marked = [...markers.map(marker => marker.value), ...overlayValues.filter((v): v is number => v != null)];
    const yMax = yDomain?.[1] ?? Math.max(0, ...(stacked ? totals : flat), ...marked);
    const yMin = yDomain?.[0] ?? Math.min(0, ...(stacked ? lows : flat), ...marked);
    const ticks = niceTicks(yMin, yMax, 5);
    const lo = yDomain ? yMin : ticks[0], hi = yDomain ? yMax : ticks[ticks.length - 1];
    const yLabels = ticks.map(t => yTickFormatter ? yTickFormatter(t) : t.toLocaleString());
    const xLabels = xs.map(x => fmtX(x, xTickFormatter));

    const horizontal = kind === 'bar' && !!horizontalBars;
    const left = horizontal ? Math.min(180, 12 + 7 * Math.max(...xLabels.map(l => l.length))) : 12 + 7 * Math.max(...yLabels.map(l => l.length));
    const margin = {top: 8, right: 12, bottom: 24, left};
    const rowHeight = 28;
    const plotH = horizontal ? Math.max(height - margin.bottom - margin.top, xs.length * rowHeight) : height - margin.top - margin.bottom;
    const svgH = plotH + margin.top + margin.bottom;
    const plotW = Math.max(40, width - margin.left - margin.right);
    const valueScale = (v: number) => (v - lo) / (hi - lo || 1);
    const y = (v: number) => margin.top + plotH - valueScale(v) * plotH;
    const vx = (v: number) => margin.left + valueScale(v) * plotW;
    const band = (horizontal ? plotH : plotW) / Math.max(1, xs.length);
    const numericX = !banded;
    const domain = numericX ? [xDomain?.[0] != null ? Number(xKey(xDomain[0] as ChartX)) : Number(xKey(xs[0])), xDomain?.[1] != null ? Number(xKey(xDomain[1] as ChartX)) : Number(xKey(xs[xs.length - 1]))] : [0, 0];
    const xPos = (index: number) => numericX
        ? margin.left + (domain[1] === domain[0] ? plotW / 2 : (Number(xKey(xs[index])) - domain[0]) / (domain[1] - domain[0]) * plotW)
        : margin.left + band * index + band / 2;
    // the billed-through marker sits between the last billed x and the first pending one
    const billedIndex = billedThrough == null ? -1 : xs.reduce((last, x, i) => xKey(x) <= xKey(billedThrough) ? i : last, -1);
    const pendingAny = billedThrough != null && xs.some(x => isPending(x, billedThrough));
    const markerX = billedIndex < 0 || !pendingAny ? null : banded ? margin.left + band * (billedIndex + 1) : (xPos(billedIndex) + xPos(billedIndex + 1)) / 2;
    const colors = series.map((s, i) => s.color ?? seriesColor(i));
    const overlayColor = overlay?.color ?? 'var(--text)';
    const stride = labelStride(xs.length, horizontal ? plotH : plotW, horizontal ? rowHeight : 64);

    // hit target bounds per x index
    const hit = (index: number) => {
        if (horizontal) return {x: margin.left, y: margin.top + band * index, width: plotW, height: band};
        const start = index === 0 ? margin.left : (xPos(index - 1) + xPos(index)) / 2;
        const end = index === xs.length - 1 ? margin.left + plotW : (xPos(index) + xPos(index + 1)) / 2;
        return banded ? {x: margin.left + band * index, y: margin.top, width: band, height: plotH} : {x: start, y: margin.top, width: Math.max(1, end - start), height: plotH};
    };
    const describe = (index: number) => {
        const x = xs[index];
        const rows = series.map((s, si) => values[si][index] == null ? null : (detailPopoverSeriesContent?.({series: s, x, y: values[si][index]!}) ?? {key: s.title, value: fmtY(values[si][index]!, s, x, yTickFormatter)}));
        const over = overlay && overlayValues[index] != null ? {key: overlay.title, value: fmtY(overlayValues[index]!, overlay, x, yTickFormatter)} : null;
        return {x, rows, over, total: stacked && series.length > 1 ? (detailTotalFormatter ?? yTickFormatter ?? ((t: number) => t.toLocaleString()))((totals[index] ?? 0) + (lows[index] ?? 0)) : null, pending: isPending(x, billedThrough)};
    };
    const textOf = (node: ReactNode) => typeof node === 'string' || typeof node === 'number' ? String(node) : '';
    const labelFor = (index: number) => {
        const d = describe(index);
        return [xLabels[index], ...d.rows.filter(Boolean).map(r => `${textOf(r!.key)} ${textOf(r!.value)}`), d.total ? `total ${d.total}` : '', d.over ? `${d.over.key} ${d.over.value}` : '', d.pending ? 'not billed yet' : ''].filter(Boolean).join(', ');
    };

    const marks: ReactNode[] = [];
    if (kind === 'bar') {
        xs.forEach((x, i) => {
            const pending = isPending(x, billedThrough);
            let base = 0, under = 0;
            const groupWidth = band * 0.7, start = (horizontal ? margin.top : margin.left) + band * i + band * 0.15;
            series.forEach((s, si) => {
                const v = values[si][i];
                if (v == null) return;
                const from = stacked ? (v < 0 ? under : base) : 0, to = stacked ? from + v : v;
                if (stacked) { if (v < 0) under = to; else base = to; }
                const slot = stacked ? {offset: 0, size: groupWidth} : {offset: groupWidth / series.length * si, size: groupWidth / series.length};
                const rect = horizontal
                    ? {x: vx(Math.min(from, to)), y: start + slot.offset, width: Math.abs(vx(to) - vx(from)), height: slot.size}
                    : {x: start + slot.offset, y: y(Math.max(from, to)), width: slot.size, height: Math.abs(y(from) - y(to))};
                marks.push(<rect key={`${si}-${i}`} {...rect} style={{fill: colors[si]}} opacity={pending ? 0.35 : 1}/>);
            });
            if (pending) {
                const top = stacked ? totals[i] : Math.max(...values.map(v => v[i] ?? 0));
                const bottom = stacked ? lows[i] : 0;
                marks.push(<rect key={`h-${i}`} x={start} y={y(top)} width={groupWidth} height={y(bottom) - y(top)} fill={`url(#${uid}hatch)`}/>);
            }
        });
    } else {
        // lines and stacked areas: billed part solid, pending part at 35% with hatch (area) or dashes (line)
        const lower = xs.map(() => 0);
        series.forEach((s, si) => {
            const pts = xs.map((_, i) => values[si][i] == null ? null : {x: xPos(i), y0: kind === 'area' ? lower[i] : 0, y1: (kind === 'area' ? lower[i] : 0) + values[si][i]!});
            const defined = pts.filter((p): p is NonNullable<typeof p> => p != null);
            if (kind === 'area') {
                pts.forEach((p, i) => p && (lower[i] = p.y1));
                const top = defined.map(p => `${p.x},${y(p.y1)}`).join(' L');
                const bottom = [...defined].reverse().map(p => `${p.x},${y(p.y0)}`).join(' L');
                if (defined.length) marks.push(<path key={`a${si}`} d={`M${top} L${bottom} Z`} style={{fill: colors[si]}} fillOpacity={0.85}/>);
            } else {
                // a gap in the data breaks the line
                const d = pts.map((p, i) => p == null ? '' : `${i === 0 || pts[i - 1] == null ? 'M' : 'L'}${p.x},${y(p.y1)}`).join(' ');
                marks.push(<path key={`l${si}`} d={d} fill="none" style={{stroke: colors[si]}} strokeWidth={2} strokeLinejoin="round"/>);
                if (defined.length === 1) marks.push(<circle key={`p${si}`} cx={defined[0].x} cy={y(defined[0].y1)} r={3} style={{fill: colors[si]}}/>);
            }
        });
    }
    // the overlay: a level tick a little wider than the bar, haloed so it reads over any fill
    const tickHalf = (kind === 'bar' ? band * 0.35 : 6) + 2;
    overlayValues.forEach((v, i) => {
        if (v == null || horizontal) return;
        const line = {x1: xPos(i) - tickHalf, x2: xPos(i) + tickHalf, y1: y(v), y2: y(v)};
        marks.push(<g key={`o${i}`}><line {...line} style={{stroke: 'var(--surface)'}} strokeWidth={5} strokeLinecap="round"/><line {...line} style={{stroke: overlayColor}} strokeWidth={2.5} strokeLinecap="round"/></g>);
    });
    const active = roving.active;
    const detail = active == null ? null : describe(active);
    const activeBox = active == null ? null : hit(active);
    const legend: LegendEntry[] = [
        ...(hideLegend ? [] : series.map((s, i) => ({title: s.title, color: colors[i], kind: kind === 'line' ? 'line' as const : 'swatch' as const}))),
        ...(markerX != null ? [{title: billedThroughLabel ?? `billed through ${fmtX(billedThrough!, xTickFormatter)}`, color: 'var(--plasma-mark)', kind: 'marker' as const},
            {title: 'not billed yet', color: 'var(--chart-hatch)', kind: 'hatch' as const}] : []),
        ...(overlay ? [{title: overlay.title, color: overlayColor, kind: 'line' as const}] : []),
        ...markers.map(marker => ({title: marker.title, color: MARKER_COLORS[marker.tone ?? 'plasma'], kind: 'marker' as const}))
    ];
    const tooltipLeft = activeBox ? (horizontal ? Math.min(width - 220, margin.left + 8) : Math.min(Math.max(0, activeBox.x + activeBox.width / 2 + 12), width - 220)) : 0;
    const tooltipTop = activeBox ? (horizontal ? activeBox.y + activeBox.height : margin.top) : 0;

    return <div className="ui-chart" ref={wrap}>
        {ariaDescription && <p className="ui-sr-only">{ariaDescription}</p>}
        <div className="ui-chart__plot">
            {yTitle && !horizontal && <div className="ui-chart__axis-title">{yTitle}</div>}
            <svg width={width} height={svgH} role="group" aria-label={ariaLabel} className="ui-chart__svg">
                <defs>
                    <Hatch id={`${uid}hatch`}/>
                    {pendingAny && kind !== 'bar' && markerX != null && <>
                        <clipPath id={`${uid}billed`}><rect x={0} y={0} width={markerX} height={svgH}/></clipPath>
                        <clipPath id={`${uid}pending`}><rect x={markerX} y={0} width={Math.max(0, width - markerX)} height={svgH}/></clipPath>
                    </>}
                </defs>
                {(horizontal ? ticks.map(t => ({t, pos: vx(t)})) : ticks.map(t => ({t, pos: y(t)}))).map(({t, pos}, i) => horizontal
                    ? <g key={t}><line x1={pos} x2={pos} y1={margin.top} y2={margin.top + plotH} className="ui-chart__grid"/><text x={pos} y={svgH - 6} textAnchor="middle" className="ui-chart__tick">{yLabels[i]}</text></g>
                    : <g key={t}><line x1={margin.left} x2={margin.left + plotW} y1={pos} y2={pos} className="ui-chart__grid"/><text x={margin.left - 8} y={pos + 4} textAnchor="end" className="ui-chart__tick">{yLabels[i]}</text></g>)}
                {xs.map((_, i) => i % stride !== 0 ? null : horizontal
                    ? <text key={i} x={margin.left - 8} y={margin.top + band * i + band / 2 + 4} textAnchor="end" className="ui-chart__tick">{xLabels[i]}</text>
                    : <text key={i} x={xPos(i)} y={svgH - 6} textAnchor="middle" className="ui-chart__tick">{xLabels[i]}</text>)}
                {activeBox && <rect {...activeBox} className="ui-chart__focus-band"/>}
                {pendingAny && kind !== 'bar' && markerX != null ? <>
                    <g clipPath={`url(#${uid}billed)`}>{marks}</g>
                    <g clipPath={`url(#${uid}pending)`} opacity={0.35} className={kind === 'line' ? 'ui-chart__pending-line' : undefined}>{marks}</g>
                    {kind === 'area' && <rect x={markerX} y={margin.top} width={margin.left + plotW - markerX} height={plotH} fill={`url(#${uid}hatch)`} clipPath={`url(#${uid}pending)`}/>}
                </> : marks}
                {markerX != null && <line x1={markerX} x2={markerX} y1={margin.top} y2={margin.top + plotH} className="ui-chart__billed"/>}
                {markers.map((marker, i) => horizontal
                    ? <line key={`m${i}`} x1={vx(marker.value)} x2={vx(marker.value)} y1={margin.top} y2={margin.top + plotH} className="ui-chart__marker" style={{stroke: MARKER_COLORS[marker.tone ?? 'plasma']}}><title>{marker.title}</title></line>
                    : <line key={`m${i}`} x1={margin.left} x2={margin.left + plotW} y1={y(marker.value)} y2={y(marker.value)} className="ui-chart__marker" style={{stroke: MARKER_COLORS[marker.tone ?? 'plasma']}}><title>{marker.title}</title></line>)}
                {active != null && kind !== 'bar' && series.map((s, si) => values[si][active] == null ? null
                    : <circle key={si} cx={xPos(active)} cy={y(kind === 'area' ? values.slice(0, si + 1).reduce((sum, v) => sum + (v[active] ?? 0), 0) : values[si][active]!)} r={4} style={{fill: colors[si], stroke: 'var(--surface)'}} strokeWidth={2}/>)}
                {xs.map((_, i) => <rect key={`hit${i}`} {...hit(i)} {...roving.props(i)} className="ui-chart__hit" role={onItemClick ? 'button' : 'img'} aria-label={labelFor(i)}/>)}
            </svg>
            {xTitle && <div className="ui-chart__axis-title ui-chart__axis-title--x">{horizontal ? yTitle ?? xTitle : xTitle}</div>}
            {detail && <div className="ui-chart__tooltip" style={{left: tooltipLeft, top: tooltipTop}} aria-hidden="true">
                <div className="ui-chart__tooltip-title mono">{xLabels[active!]}{detail.pending && <span className="ui-chart__tooltip-note"> not billed yet</span>}</div>
                {detail.rows.map((row, i) => row && <div key={i} className="ui-chart__tooltip-row"><span className="ui-chart__swatch" style={{'--swatch': colors[i]} as React.CSSProperties}/><span>{row.key}</span><span className="mono">{row.value}</span></div>)}
                {detail.total && <div className="ui-chart__tooltip-row ui-chart__tooltip-total"><span/><span>Total</span><span className="mono">{detail.total}</span></div>}
                {detail.over && <div className="ui-chart__tooltip-row"><span className="ui-chart__swatch ui-chart__swatch--line" style={{'--swatch': overlayColor} as React.CSSProperties}/><span>{detail.over.key}</span><span className="mono">{detail.over.value}</span></div>}
            </div>}
        </div>
        <Legend entries={legend} title={legendTitle}/>
        <DataTable caption={ariaLabel} head={[xTitle ?? 'Value', ...series.map(s => s.title), ...(overlay ? [overlay.title] : [])]}
            rows={xs.map((x, i) => [xLabels[i] + (isPending(x, billedThrough) ? ' (not billed yet)' : ''), ...series.map((s, si) => values[si][i] == null ? '' : fmtY(values[si][i]!, s, x, yTickFormatter)),
                ...(overlay ? [overlayValues[i] == null ? '' : fmtY(overlayValues[i]!, overlay, x, yTickFormatter)] : [])])}/>
    </div>;
}

export const LineChart = <X extends ChartX>(props: CartesianChartProps<X>) => <Cartesian {...props} kind="line"/>;
export const AreaChart = <X extends ChartX>(props: CartesianChartProps<X>) => <Cartesian {...props} kind="area"/>;
export const BarChart = <X extends ChartX>(props: CartesianChartProps<X>) => <Cartesian {...props} kind="bar"/>;

// --- Pie and donut ------------------------------------------------------------------------------
export interface PieChartDatum {title: string; value: number; color?: string; description?: string; lastUpdate?: string}
export interface PieChartProps<T extends PieChartDatum = PieChartDatum> extends ChartStatus {
    data: ReadonlyArray<T>;
    variant?: 'pie' | 'donut';
    size?: 'small' | 'medium' | 'large';
    innerMetricValue?: string;
    innerMetricDescription?: string;
    hideDescriptions?: boolean;
    detailPopoverContent?: (datum: T, sum: number) => ReadonlyArray<{key: string; value: ReactNode}>;
    segmentDescription?: (datum: T, sum: number) => string;
    onHighlightChange?: NonCancelableEventHandler<{highlightedSegment: T | null}>;
    visibleSegments?: ReadonlyArray<T>;
    /** new: drill-down from a segment */
    onItemClick?: NonCancelableEventHandler<{datum: T}>;
}

const PIE_SIZE = {small: 120, medium: 180, large: 260};

export function PieChart<T extends PieChartDatum>(props: PieChartProps<T>) {
    const {data, variant = 'pie', size = 'medium', innerMetricValue, innerMetricDescription, hideLegend, hideDescriptions, detailPopoverContent, segmentDescription,
        visibleSegments, onHighlightChange, onItemClick, ariaLabel, ariaDescription, legendTitle} = props;
    const shown = visibleSegments ?? data;
    const segments = shown.filter(d => d.value > 0);
    const sum = segments.reduce((total, d) => total + d.value, 0);
    const roving = useRoving(segments.length, onItemClick ? index => fire(onItemClick, {datum: segments[index]}) : undefined);
    const active = roving.active;
    useEffect(() => {
        if (onHighlightChange) fire(onHighlightChange, {highlightedSegment: active == null ? null : segments[active] ?? null});
        // fires on highlight moves only, not on every render
    }, [active]);
    const px = PIE_SIZE[size];
    if (props.statusType === 'loading' || props.statusType === 'error' || sum === 0) return <div className="ui-chart"><StatusBlock props={props} height={px}/></div>;
    const r = px / 2, inner = variant === 'donut' ? r * 0.62 : 0;
    const colors = segments.map((d, i) => d.color ?? seriesColor(i));
    const percent = (d: T) => `${(d.value / sum * 100).toFixed(d.value / sum < 0.1 ? 1 : 0)}%`;
    let angle = -Math.PI / 2;
    const arcs = segments.map(d => {
        const sweep = d.value / sum * Math.PI * 2;
        const a0 = angle, a1 = angle + Math.min(sweep, Math.PI * 2 - 1e-4);
        angle += sweep;
        const point = (a: number, radius: number) => `${r + radius * Math.cos(a)},${r + radius * Math.sin(a)}`;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        return inner > 0
            ? `M${point(a0, r)} A${r},${r} 0 ${large} 1 ${point(a1, r)} L${point(a1, inner)} A${inner},${inner} 0 ${large} 0 ${point(a0, inner)} Z`
            : `M${r},${r} L${point(a0, r)} A${r},${r} 0 ${large} 1 ${point(a1, r)} Z`;
    });
    const details = (d: T) => detailPopoverContent?.(d, sum) ?? [{key: 'Value', value: d.value.toLocaleString()}, {key: 'Share', value: percent(d)}];
    const label = (d: T) => [d.title, ...details(d).map(item => `${item.key} ${typeof item.value === 'string' || typeof item.value === 'number' ? item.value : ''}`)].join(', ');
    return <div className="ui-chart ui-chart--pie">
        {ariaDescription && <p className="ui-sr-only">{ariaDescription}</p>}
        <div className="ui-chart__pie">
            <div className="ui-chart__pie-plot" style={{width: px, height: px}}>
                <svg width={px} height={px} role="group" aria-label={ariaLabel}>
                    {arcs.map((d, i) => <path key={segments[i].title} d={d} style={{fill: colors[i], stroke: 'var(--surface)'}} strokeWidth={1.5}
                        className={cx('ui-chart__segment', active != null && active !== i && 'ui-chart__segment--dim')}
                        role={onItemClick ? 'button' : 'img'} aria-label={label(segments[i])} {...roving.props(i)}/>)}
                </svg>
                {variant === 'donut' && (innerMetricValue || innerMetricDescription) && <div className="ui-chart__inner" aria-hidden="true">
                    {innerMetricValue && <div className="ui-chart__inner-value mono">{innerMetricValue}</div>}
                    {innerMetricDescription && <div className="ui-chart__inner-label">{innerMetricDescription}</div>}
                </div>}
                {active != null && <div className="ui-chart__tooltip ui-chart__tooltip--pie" aria-hidden="true">
                    <div className="ui-chart__tooltip-title">{segments[active].title}</div>
                    {details(segments[active]).map(item => <div key={item.key} className="ui-chart__tooltip-row"><span/><span>{item.key}</span><span className="mono">{item.value}</span></div>)}
                </div>}
            </div>
            {!hideLegend && <ul className="ui-chart__legend ui-chart__legend--list" aria-label={legendTitle ?? 'Legend'}>
                {segments.map((d, i) => <li key={d.title}>
                    <span className="ui-chart__swatch" style={{'--swatch': colors[i]} as React.CSSProperties}/>
                    <span className="ui-chart__legend-title">{d.title}{!hideDescriptions && (segmentDescription?.(d, sum) ?? d.description) && <span className="ui-chart__legend-desc">{segmentDescription?.(d, sum) ?? d.description}</span>}</span>
                    <span className="mono">{percent(d)}</span>
                </li>)}
            </ul>}
        </div>
        <DataTable caption={ariaLabel} head={['Segment', 'Value', 'Share']} rows={segments.map(d => [d.title, d.value.toLocaleString(), percent(d)])}/>
    </div>;
}
