import {createContext, ReactNode, useContext, useState} from 'react';
import {csvCell, downloadCsv} from '../../common/csv';
import {Box, Button, CollectionPreferences, Header, Pagination, Table, TableProps, TextFilter, Select, SpaceBetween, useCollection} from '../../ui';

export const ReportLoading = createContext(false);
export const ReportUser = createContext('');

export interface InsightColumn<T> extends TableProps.ColumnDefinition<T> {
    id: string;
    label: string;
    value: (row: T) => string | number | null | undefined;
}
export function readPreferences<T>(key: string, fallback: T): T {
    try {return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;} catch {return fallback;}
}
export function savePreferences(key: string, value: unknown) {
    try {localStorage.setItem(key, JSON.stringify(value));} catch { /* Storage can be disabled. */ }
}
export default function InsightsTable<T>({title, rows, columns, empty, defaultSort, hidden = [], tableId = title, description, jobSort = false, onJobSort, exportLabel = 'Export CSV', footer, id}: {title: string; rows: T[]; columns: InsightColumn<T>[]; empty: string; defaultSort?: string; hidden?: string[]; tableId?: string; description?: ReactNode; jobSort?: boolean; onJobSort?: (sort: 'cost' | 'wasted_core_hours') => void; exportLabel?: string; footer?: ReactNode; id?: string}) {
    const loading = useContext(ReportLoading);
    const username = useContext(ReportUser);
    const key = `reporting.table.${tableId}`;
    const defaults = columns.map(column => ({id: column.id, visible: !hidden.includes(column.id)}));
    const [display, setDisplay] = useState(() => readPreferences(key, defaults));
    const available = columns.filter(column => rows.some(row => column.value(row) != null));
    // numbers read down a column: mono, tabular and right-aligned
    const numeric = (column: InsightColumn<T>) => rows.some(row => typeof column.value(row) === 'number');
    const definitions = available.map(column => ({...column, ...(numeric(column) ? {align: 'end' as const, cell: (row: T) => <span className="mono">{column.cell(row)}</span>} : {}), sortingField: column.id, sortingComparator: (a: T, b: T) => {
        const av = column.value(a), bv = column.value(b);
        if (av == null) return bv == null ? 0 : -1;
        if (bv == null) return 1;
        return typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
    }}));
    const {items, collectionProps, filterProps, paginationProps, filteredItemsCount, allPageItems, actions} = useCollection(rows, {
        filtering: {filteringFunction: (row, text) => columns.some(column => String(column.value(row) ?? '').toLowerCase().includes(text.toLowerCase())), empty: loading ? null : <Box>{empty}</Box>, noMatch: loading ? null : <Box>No matches</Box>},
        pagination: {pageSize: 25}, sorting: {defaultState: {sortingColumn: definitions.find(column => column.id === defaultSort) ?? definitions[0] ?? {}, isDescending: true}}
    });
    const table = <Table {...collectionProps} footer={footer} loading={loading && !rows.length} loadingText="Loading rows" stickyColumns={{first: 1}} items={items} columnDefinitions={definitions} columnDisplay={display.filter(column => available.some(item => item.id === column.id))}
        ariaLabels={{tableLabel: title}} header={<Header variant="h2" description={description} counter={`(${rows.length})`} actions={<Button disabled={!rows.length} onClick={() => {
            const selected = display.filter(column => column.visible).flatMap(column => available.filter(item => item.id === column.id));
            downloadCsv(`${title.toLowerCase().replaceAll(' ', '-')}${username ? `-${encodeURIComponent(username)}` : ''}.csv`, [selected.map(column => csvCell(column.label)).join(','), ...allPageItems.map(row => selected.map(column => csvCell(column.value(row))).join(','))].join('\r\n'));
        }}>{exportLabel}</Button>}>{title}</Header>}
        filter={<SpaceBetween size="s" direction="horizontal">{jobSort && <span className="costs-jobsort"><Select ariaLabel="Sort jobs" options={[{label: 'Highest cost', value: 'cost'}, {label: 'Most unused cores', value: 'wasted_core_hours'}]}
            selectedOption={{label: collectionProps.sortingColumn?.sortingField === 'wasted_core_hours' ? 'Most unused cores' : 'Highest cost', value: collectionProps.sortingColumn?.sortingField ?? 'cost'}}
            onChange={({detail}) => onJobSort ? onJobSort(detail.selectedOption.value as 'cost' | 'wasted_core_hours') : actions.setSorting({sortingColumn: definitions.find(column => column.id === detail.selectedOption.value) ?? {}, isDescending: true})}/></span>}
        <TextFilter {...filterProps} filteringAriaLabel={`Find in ${title}`} filteringPlaceholder="Find rows" countText={`${filteredItemsCount} matches`}/></SpaceBetween>}
        pagination={paginationProps.pagesCount > 1 && <Pagination {...paginationProps} ariaLabels={{nextPageLabel: 'Next page', previousPageLabel: 'Previous page', pageLabel: page => `Page ${page}`}}/>}
        preferences={<CollectionPreferences title="Table preferences" confirmLabel="Confirm" cancelLabel="Cancel" preferences={{contentDisplay: display}}
            contentDisplayPreference={{title: 'Columns', options: available.map(column => ({id: column.id, label: column.label}))}}
            onConfirm={({detail}) => {const next = [...(detail.contentDisplay ?? display)]; setDisplay(next); savePreferences(key, next);}}/>}/>;
    return id ? <section id={id} tabIndex={-1} className="costs-anchor">{table}</section> : table;
}
