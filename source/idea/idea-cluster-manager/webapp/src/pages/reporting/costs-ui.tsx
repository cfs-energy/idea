// Small pieces every cost view shares: the info popover title, a budget meter, and the chart panel
// whose chart always has a table and a CSV beside it (DESIGN.md "Charts").
import React, {ReactNode, useId, useState} from 'react';
import {Button, Container, Header, Popover} from '../../ui';
import {csvCell, downloadCsv} from '../../common/csv';
import './costs.css';

export const Missing = () => <span role="img" aria-label="No data">—</span>;

export function InfoTitle({title, children}: {title: string; children: ReactNode}) {
    // a no-break space keeps the info button on the line of the title's last word when the title wraps
    return <span className="costs-info">{title}{'\u00a0'}<span onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
        <Popover header={title} content={children} dismissAriaLabel="Close information" triggerType="custom">
            <Button variant="inline-icon" iconName="status-info" ariaLabel={`About ${title}`}/>
        </Popover>
    </span></span>;
}

export type Tone = 'ok' | 'warn' | 'over' | 'info' | 'muted';

/** A thin bar for "how much of a limit", with the number beside it. The text carries the meaning, the color repeats it. */
export function Meter({value, label, tone = 'info', text}: {value: number; label: string; tone?: Tone; text?: string}) {
    const shown = Math.max(0, Math.min(100, value));
    return <span className="costs-meter">
        <span className="costs-meter__track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-valuetext={text}>
            <span className={`costs-meter__fill costs-tone--${tone}`} style={{width: `${shown}%`}}/>
        </span>
        {text != null && <span className={`costs-meter__value mono costs-text--${tone}`}>{text}</span>}
    </span>;
}

export interface ChartData {
    columns: string[];
    /** raw values: the CSV keeps full precision, the table formats with `format` */
    rows: (string | number | null)[][];
    format?: (value: number, column: number) => string;
}

export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function chartCsv(data: ChartData) {
    return [data.columns.map(csvCell).join(','), ...data.rows.map(row => row.map(csvCell).join(','))].join('\r\n');
}

/**
 * A panel around one chart. "Table" shows the same numbers as a table under the chart, and "CSV"
 * downloads them; both name the chart for screen readers. The chart itself also carries a hidden table.
 */
export function ChartPanel({title, info, description, data, filename, footer, actions, children, className}: {
    title: string; info?: ReactNode; description?: ReactNode; data: ChartData; filename?: string; footer?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string;
}) {
    const [table, setTable] = useState(false);
    const tableId = useId();
    const empty = data.rows.length === 0;
    return <Container className={`costs-chart ${className ?? ''}`} header={<Header variant="h2" description={description} actions={<span className="costs-chart__tools">
        {actions}
        <span className="costs-chart__links">
        <Button variant="inline-link" ariaExpanded={table} ariaControls={tableId} ariaLabel={`${table ? 'Hide' : 'Show'} ${title} as a table`} disabled={empty}
            onClick={() => setTable(value => !value)}>{table ? 'Chart only' : 'Table'}</Button>
        <Button variant="inline-link" iconName="download" ariaLabel={`Download ${title} as CSV`} disabled={empty}
            onClick={() => downloadCsv(filename ?? `${slug(title)}.csv`, chartCsv(data))}>CSV</Button>
        </span>
    </span>}>{info ? <InfoTitle title={title}>{info}</InfoTitle> : title}</Header>}>
        {children}
        {footer && <div className="costs-chart__note">{footer}</div>}
        <div id={tableId} hidden={!table}>
            {table && <div className="costs-chart__table">
                <table aria-label={`${title} values`}>
                    <thead><tr>{data.columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
                    <tbody>{data.rows.map((row, index) => <tr key={index}>{row.map((cell, i) => i === 0
                        ? <th key={i} scope="row">{cell}</th>
                        : <td key={i} className="mono">{cell == null ? <Missing/> : typeof cell === 'number' && data.format ? data.format(cell, i) : cell}</td>)}</tr>)}</tbody>
                </table>
            </div>}
        </div>
    </Container>;
}

/** Horizontal share bars, for a short ranked list (storage by type). */
export function ShareBars({rows, format, label}: {rows: {name: string; detail?: string; value: number; color: string}[]; format: (value: number) => string; label: string}) {
    const max = Math.max(0, ...rows.map(row => row.value));
    return <ul className="costs-share" aria-label={label}>
        {rows.map(row => <li key={row.name} className="costs-share__row">
            <span className="costs-share__name">{row.name}{row.detail && <span className="costs-share__detail mono">{row.detail}</span>}</span>
            <span className="costs-share__track" aria-hidden="true"><span className="costs-share__fill" style={{width: `${max > 0 ? Math.max(0, row.value) / max * 100 : 0}%`, background: row.color} as React.CSSProperties}/></span>
            <span className="costs-share__value mono">{format(row.value)}</span>
        </li>)}
    </ul>;
}
