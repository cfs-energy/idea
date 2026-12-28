// Table and its slots: Pagination, TextFilter, PropertyFilter, CollectionPreferences, plus useCollection
// (client filter, sort and paging). The table never sorts on its own: it reports onSortingChange,
// and either useCollection (client) or the page (server) reorders the items.
import React, {ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {CancelableEventHandler, cx, fire, NonCancelableEventHandler} from './core';
import {Icon} from './icons';
import {Button} from './actions';
import {Checkbox, Input, RadioGroup} from './forms';
import {Modal} from './overlays';
import {Select, SelectProps} from './select';
import {StatusIndicator} from './feedback';
import {usePhone} from './media';
import {sentenceCase} from './text';
import {isDataText} from './format';

export declare namespace TableProps {
    type Variant = 'container' | 'embedded' | 'borderless' | 'stacked' | 'full-page';
    type SelectionType = 'single' | 'multi';
    type TrackBy<T> = string | ((item: T) => string);
    interface ColumnDefinition<T> {
        id?: string;
        header: ReactNode;
        cell: (item: T) => ReactNode;
        sortingField?: string;
        sortingComparator?: (a: T, b: T) => number;
        sortingDisabled?: boolean;
        width?: number | string;
        minWidth?: number | string;
        maxWidth?: number | string;
        isRowHeader?: boolean;
        /** new: an explanation beside the header (an info popover), kept outside the sort button */
        headerInfo?: ReactNode;
        /** new: right-align numbers (and set them in the mono face with tabular figures) */
        align?: 'start' | 'end' | 'center';
        /** new: on a card, this field takes the card's full width (a status line, a progress bar) */
        cardSpan?: 'full';
        /** new: left out of a phone card when the card is derived from the columns */
        cardHidden?: boolean;
        /** new: false drops the field's label on a card, for a value that names itself (a status: "● Enabled") */
        cardLabel?: false;
        /** new: this column takes the table's spare width (default: the row header column; false on it opts out). The others sit at their
         * content width, so a wide screen does not spread them apart or squeeze them onto extra lines */
        grow?: boolean;
        /** new: the column's values never wrap, also when the table wraps lines (short states, dates, ids) */
        nowrap?: boolean;
        /** new: left out while the table's box is narrower than this many px, so a mid-size screen keeps the
         * columns that matter in view instead of scrolling them off */
        hideBelow?: number;
        /** new: when the table is wider than its box, columns with a dropOrder step aside, lowest first, until the rest
         * fit, and come back once the box is wide enough again. A column cut to a letter under a sticky end column
         * (or scrolled out of sight) says less than no column at all */
        dropOrder?: number;
        /** new: off until the user turns it on in column preferences (IdeaTable); a plain Table without
         * visibleColumns or columnDisplay leaves it out */
        hiddenByDefault?: boolean;
        ariaLabel?: (data: {sorted: boolean; descending: boolean; disabled: boolean}) => string;
    }
    interface SortingColumn<T> {sortingField?: string; sortingComparator?: (a: T, b: T) => number}
    interface SortingState<T> {sortingColumn: SortingColumn<T>; isDescending?: boolean}
    interface SelectionChangeDetail<T> {selectedItems: T[]}
    interface ColumnDisplayProperties {id: string; visible: boolean}
    interface AriaLabels<T> {
        tableLabel?: string;
        selectionGroupLabel?: string;
        allItemsSelectionLabel?: (data: {selectedItems: ReadonlyArray<T>}) => string;
        itemSelectionLabel?: (data: {selectedItems: ReadonlyArray<T>}, item: T) => string;
        expandButtonLabel?: (item: T) => string;
        collapseButtonLabel?: (item: T) => string;
    }
    interface ExpandableRows<T> {
        getItemChildren: (item: T) => ReadonlyArray<T>;
        isItemExpandable: (item: T) => boolean;
        expandedItems: ReadonlyArray<T>;
        onExpandableItemToggle: NonCancelableEventHandler<{item: T; expanded: boolean}>;
    }
    interface OnRowClickDetail<T> {rowIndex: number; item: T}
    interface OnRowContextMenuDetail<T> extends OnRowClickDetail<T> {clientX: number; clientY: number}
}

export interface TableProps<T = any> {
    items: ReadonlyArray<T>;
    columnDefinitions: ReadonlyArray<TableProps.ColumnDefinition<T>>;
    trackBy?: TableProps.TrackBy<T>;
    variant?: TableProps.Variant;
    header?: ReactNode;
    footer?: ReactNode;
    filter?: ReactNode;
    pagination?: ReactNode;
    preferences?: ReactNode;
    empty?: ReactNode;
    loading?: boolean;
    loadingText?: string;
    /** new: replaces the rows with an error and its recovery action */
    errorText?: ReactNode;
    selectionType?: TableProps.SelectionType;
    selectedItems?: ReadonlyArray<T>;
    onSelectionChange?: NonCancelableEventHandler<TableProps.SelectionChangeDetail<T>>;
    isItemDisabled?: (item: T) => boolean;
    sortingColumn?: TableProps.SortingColumn<T>;
    sortingDescending?: boolean;
    sortingDisabled?: boolean;
    onSortingChange?: NonCancelableEventHandler<TableProps.SortingState<T>>;
    visibleColumns?: ReadonlyArray<string>;
    columnDisplay?: ReadonlyArray<TableProps.ColumnDisplayProperties>;
    wrapLines?: boolean;
    stripedRows?: boolean;
    stickyHeader?: boolean;
    stickyColumns?: {first?: number; last?: number};
    resizableColumns?: boolean;
    expandableRows?: TableProps.ExpandableRows<T>;
    onRowClick?: NonCancelableEventHandler<TableProps.OnRowClickDetail<T>>;
    onRowContextMenu?: CancelableEventHandler<TableProps.OnRowContextMenuDetail<T>>;
    ariaLabels?: TableProps.AriaLabels<T>;
    contentDensity?: 'comfortable' | 'compact';
    /** new: on a phone, render each item as a card of these column ids instead of a table row: the first is
     * the card's title, the second a line under it ('' for none), the rest label and value pairs. Not given,
     * a phone gets cards derived from the visible columns; false opts out. Wider screens always get rows. */
    cardColumns?: ReadonlyArray<string> | false;
    /** new: a total under the rows, drawn through the same column cells so it lines up with them; a last card on a phone */
    totalItem?: T;
    /** new: on a phone with cards, while rows are selected, the header's actions pin to the bottom of the screen, under the thumb */
    phoneSelectionBar?: boolean;
}

const keyOf = <T, >(trackBy: TableProps.TrackBy<T> | undefined, item: T): unknown =>
    trackBy == null ? item : typeof trackBy === 'function' ? trackBy(item) : (item as Record<string, unknown>)[trackBy];

const isSortedBy = <T, >(column: TableProps.ColumnDefinition<T>, sorting?: TableProps.SortingColumn<T>) => sorting != null && (
    (column.sortingField != null && column.sortingField === sorting.sortingField) || (column.sortingComparator != null && column.sortingComparator === sorting.sortingComparator));

const INTERACTIVE = 'a, button, input, select, textarea, label, [role="button"], [role="menuitem"]';

export function Table<T>(props: TableProps<T>) {
    const {items, columnDefinitions, trackBy, variant = 'container', header, footer, filter, pagination, preferences, empty, loading, loadingText, errorText,
        selectionType, selectedItems = [], onSelectionChange, isItemDisabled = () => false, sortingColumn, sortingDescending, sortingDisabled, onSortingChange,
        visibleColumns, columnDisplay, wrapLines, stripedRows, stickyHeader, stickyColumns, resizableColumns, expandableRows, onRowClick, onRowContextMenu, ariaLabels = {}, contentDensity, cardColumns, totalItem, phoneSelectionBar} = props;
    const radioName = useId();
    const phone = usePhone();
    const [widths, setWidths] = useState<Record<string, number>>({});
    const scroller = useRef<HTMLDivElement>(null);
    // a table wider than its box can be scrolled from the keyboard once the box takes focus
    const [overflowing, setOverflowing] = useState(false);
    // a wide table says there is more to the right until the last column is in view
    const [atEnd, setAtEnd] = useState(true);
    // the table's own width, for columns that step aside on a narrow box (column.hideBelow)
    const root = useRef<HTMLDivElement>(null);
    const [boxWidth, setBoxWidth] = useState(0);
    useLayoutEffect(() => {
        const box = root.current;
        if (!box || typeof ResizeObserver === 'undefined' || !columnDefinitions.some(column => column.hideBelow)) return;
        const observer = new ResizeObserver(() => setBoxWidth(box.clientWidth));
        observer.observe(box);
        setBoxWidth(box.clientWidth);
        return () => observer.disconnect();
    }, [columnDefinitions]);
    const allColumns = useMemo(() => {
        if (columnDisplay) {
            return columnDisplay.filter(entry => entry.visible).map(entry => columnDefinitions.find(column => column.id === entry.id)).filter((column): column is TableProps.ColumnDefinition<T> => !!column);
        }
        return visibleColumns ? columnDefinitions.filter(column => column.id == null || visibleColumns.includes(column.id)) : columnDefinitions.filter(column => !column.hiddenByDefault);
    }, [columnDefinitions, visibleColumns, columnDisplay]);
    // dropOrder columns stepped aside, each with the table width it needed, so it comes back when the box reaches that
    const [squeezed, setSqueezed] = useState<{id: string; need: number}[]>([]);
    const columns = (boxWidth > 0 ? allColumns.filter(column => !column.hideBelow || boxWidth >= column.hideBelow) : allColumns)
        .filter(column => !squeezed.some(entry => entry.id === column.id));
    const droppable = useRef<string[]>([]);
    droppable.current = columns.filter(column => column.dropOrder != null && column.id).sort((a, b) => a.dropOrder! - b.dropOrder!).map(column => column.id!);
    const cardIds = cardColumns === false || !phone ? undefined : cardColumns ?? deriveCardColumns(allColumns);
    // the table (and so its scroll box) comes back when cards give way to rows
    const asTable = cardIds == null;
    useLayoutEffect(() => {
        const box = scroller.current;
        if (!box || typeof ResizeObserver === 'undefined') return;
        const measure = () => {
            const over = box.scrollWidth > box.clientWidth + 1;
            setOverflowing(over);
            setAtEnd(box.scrollLeft + box.clientWidth >= box.scrollWidth - 1);
            setSqueezed(current => {
                if (over && droppable.current.length) return [...current, {id: droppable.current[0], need: box.scrollWidth}];
                const last = current[current.length - 1];
                return !over && last && box.clientWidth >= last.need ? current.slice(0, -1) : current;
            });
        };
        const observer = new ResizeObserver(measure);
        observer.observe(box);
        if (box.firstElementChild) observer.observe(box.firstElementChild);
        box.addEventListener('scroll', measure, {passive: true});
        measure();
        return () => {
            observer.disconnect();
            box.removeEventListener('scroll', measure);
        };
    }, [asTable]);
    // expandable rows flatten into (item, level) pairs
    const rows = useMemo(() => {
        const out: {item: T; level: number}[] = [];
        const walk = (list: ReadonlyArray<T>, level: number) => list.forEach(item => {
            out.push({item, level});
            if (expandableRows?.isItemExpandable(item) && expandableRows.expandedItems.some(open => keyOf(trackBy, open) === keyOf(trackBy, item))) walk(expandableRows.getItemChildren(item), level + 1);
        });
        walk(items, 1);
        return out;
    }, [items, expandableRows, trackBy]);

    const selectedKeys = new Set(selectedItems.map(item => keyOf(trackBy, item)));
    const isSelected = (item: T) => selectedKeys.has(keyOf(trackBy, item));
    const selectable = items.filter(item => !isItemDisabled(item));
    const allSelected = selectable.length > 0 && selectable.every(isSelected);
    const someSelected = !allSelected && selectable.some(isSelected);
    const toggle = (item: T) => {
        if (isItemDisabled(item)) return;
        const next = selectionType === 'single' ? [item] : isSelected(item) ? selectedItems.filter(other => keyOf(trackBy, other) !== keyOf(trackBy, item)) : [...selectedItems, item];
        fire(onSelectionChange, {selectedItems: next});
    };
    const sortBy = (column: TableProps.ColumnDefinition<T>) => {
        const same = isSortedBy(column, sortingColumn);
        fire(onSortingChange, {sortingColumn: column, isDescending: same ? !sortingDescending : false});
    };
    const span = columns.length + (selectionType ? 1 : 0);
    // a table wider than its box keeps its first column in view while the rest scrolls
    const stickyFirst = (stickyColumns?.first ?? 0) > 0 || overflowing;
    // the row's actions stay in view at the right edge while the middle scrolls
    const stickyLast = (stickyColumns?.last ?? 0) > 0 && overflowing;
    const lastIndex = columns.length - 1;
    // one column takes the spare width: the one marked grow, else the row header
    const growIndex = columns.some(column => column.grow) ? columns.findIndex(column => column.grow) : columns.findIndex(column => column.isRowHeader && column.grow !== false);
    const interactiveRows = !!(onRowClick || onRowContextMenu);
    const rowContext = (event: React.MouseEvent | React.KeyboardEvent, item: T, rowIndex: number) => {
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        const point = 'clientX' in event ? {clientX: event.clientX, clientY: event.clientY} : {clientX: rect.left + 16, clientY: rect.bottom};
        fire(onRowContextMenu, {item, rowIndex, ...point}, event);
    };

    const selectControl = (item: T, selected: boolean, disabled: boolean) => selectionType === 'multi'
        ? <input type="checkbox" className="ui-check__box" checked={selected} disabled={disabled} onChange={() => toggle(item)}
            aria-label={ariaLabels.itemSelectionLabel?.({selectedItems}, item) ?? 'Select row'}/>
        : <input type="radio" className="ui-radio__input" name={radioName} checked={selected} disabled={disabled} onChange={() => toggle(item)}
            aria-label={ariaLabels.itemSelectionLabel?.({selectedItems}, item) ?? 'Select row'}/>;

    let body: ReactNode;
    if (loading) {
        body = SKELETON_ROWS.map(row => <tr key={row} aria-hidden={row > 0 || undefined}>
            {selectionType && <td className="ui-table__select"/>}
            {columns.map((column, index) => <td key={column.id ?? index} className={cx(column.align && `ui-table__cell--${column.align}`)}>
                {row === 0 && index === 0 && <span className="ui-sr-only" role="status">{loadingText ?? 'Loading'}</span>}
                <span className="ui-table__skeleton" style={{width: skeletonWidth(column)}}/>
            </td>)}
        </tr>);
    } else if (errorText) {
        body = <tr><td colSpan={span} className="ui-table__state"><StatusIndicator type="error">{errorText}</StatusIndicator></td></tr>;
    } else if (rows.length === 0) {
        body = <tr><td colSpan={span} className="ui-table__state">{empty ?? 'No records'}</td></tr>;
    } else {
        body = rows.map(({item, level}, rowIndex) => {
            const selected = selectionType ? isSelected(item) : false;
            const disabled = isItemDisabled(item);
            const expandable = expandableRows?.isItemExpandable(item) ?? false;
            const expanded = expandable && expandableRows!.expandedItems.some(open => keyOf(trackBy, open) === keyOf(trackBy, item));
            const key = keyOf(trackBy, item);
            return <tr key={typeof key === 'string' || typeof key === 'number' ? key : rowIndex} aria-selected={selectionType ? selected : undefined}
                aria-level={expandableRows ? level : undefined} aria-expanded={expandable ? expanded : undefined}
                className={cx('ui-table__row', selected && 'ui-table__row--selected', interactiveRows && 'ui-table__row--interactive')}
                tabIndex={interactiveRows ? 0 : undefined}
                onClick={event => {
                    if ((event.target as HTMLElement).closest(INTERACTIVE)) return;
                    fire(onRowClick, {item, rowIndex});
                }}
                onContextMenu={onRowContextMenu ? event => rowContext(event, item, rowIndex) : undefined}
                onKeyDown={interactiveRows ? event => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        fire(onRowClick, {item, rowIndex});
                    }
                    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) rowContext(event, item, rowIndex);
                } : undefined}>
                {selectionType && <td className={cx('ui-table__select', stickyFirst && 'ui-table__sticky')}><label className="ui-table__hit">{selectControl(item, selected, disabled)}</label></td>}
                {columns.map((column, index) => {
                    const Cell = column.isRowHeader ? 'th' : 'td';
                    const content = column.cell(item);
                    return <Cell key={column.id ?? index} scope={column.isRowHeader ? 'row' : undefined}
                        className={cx('ui-table__cell', column.align && `ui-table__cell--${column.align}`, column.nowrap && 'ui-table__cell--nowrap', index === 0 && stickyFirst && 'ui-table__sticky', index === 0 && stickyFirst && selectionType && 'ui-table__sticky--after-select', index === lastIndex && index > 0 && stickyLast && 'ui-table__sticky-end')}>
                        {index === 0 && expandableRows
                            ? <span className="ui-table__tree" style={{paddingInlineStart: (level - 1) * 20}}>
                                {expandable
                                    ? <button type="button" className="ui-table__expand" aria-label={(expanded ? ariaLabels.collapseButtonLabel : ariaLabels.expandButtonLabel)?.(item) ?? (expanded ? 'Collapse' : 'Expand')}
                                        aria-expanded={expanded} onClick={() => fire(expandableRows.onExpandableItemToggle, {item, expanded: !expanded})}><Icon name={expanded ? 'angle-down' : 'angle-right'}/></button>
                                    : <span className="ui-table__expand-spacer"/>}
                                {content}
                            </span>
                            : content}
                    </Cell>;
                })}
            </tr>;
        });
    }

    // title and subtitle keep their slots ('' leaves one empty); unknown field ids drop out
    const byId = (id: string) => columnDefinitions.find(column => column.id === id);
    const cardFields = cardIds && cardIds.map(byId);
    let cards: ReactNode = null;
    if (cardFields) {
        const [title, subtitle] = cardFields;
        const fields = cardFields.slice(2).filter((column): column is TableProps.ColumnDefinition<T> => !!column);
        const state = (content: ReactNode) => <div className="ui-table__state">{content}</div>;
        cards = loading ? <ul className="ui-table__cards" aria-busy="true">
                <li className="ui-sr-only" role="status">{loadingText ?? 'Loading'}</li>
                {SKELETON_ROWS.slice(0, 3).map(row => <li key={row} aria-hidden="true" className="ui-table__card ui-table__card--skeleton">
                    <span className="ui-table__skeleton"/><span className="ui-table__skeleton"/><span className="ui-table__skeleton"/>
                </li>)}
            </ul>
            : errorText ? state(<StatusIndicator type="error">{errorText}</StatusIndicator>)
            : items.length === 0 ? state(empty ?? 'No records')
            : <ul className="ui-table__cards" aria-label={ariaLabels.tableLabel}>
                {[...items, ...(totalItem != null ? [totalItem] : [])].map((item, index) => {
                    const selected = selectionType ? isSelected(item) : false;
                    const key = keyOf(trackBy, item);
                    const total = totalItem != null && index === items.length;
                    const cardInteractive = interactiveRows && !total;
                    return <li key={total ? '!total' : typeof key === 'string' || typeof key === 'number' ? key : index}
                        className={cx('ui-table__card', selected && 'ui-table__card--selected', total && 'ui-table__card--total', cardInteractive && 'ui-table__card--interactive')}
                        tabIndex={cardInteractive ? 0 : undefined}
                        onClick={cardInteractive ? event => {
                            if ((event.target as HTMLElement).closest(INTERACTIVE)) return;
                            fire(onRowClick, {item, rowIndex: index});
                        } : undefined}
                        onKeyDown={cardInteractive ? event => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                fire(onRowClick, {item, rowIndex: index});
                            }
                        } : undefined}>
                        <div className="ui-table__card-head">
                            {selectionType && !total && <label className="ui-table__card-select">{selectControl(item, selected, isItemDisabled(item))}</label>}
                            <div className="ui-table__card-heading">
                                {title && <div className="ui-table__card-title">{title.cell(item)}</div>}
                                {subtitle && (cell => <div className={cx('ui-table__card-subtitle', isDataText(cell) && 'mono')}>{cell}</div>)(subtitle.cell(item))}
                            </div>
                        </div>
                        {fields.length > 0 && <dl className="ui-table__card-fields">
                            {fields.map((column, field) => <div key={column.id ?? field} className={cx(column.cardSpan === 'full' && 'ui-table__card-field--full', column.align === 'end' && 'ui-table__card-field--number')}>
                                <dt className={cx(column.cardLabel === false && 'ui-sr-only')}>{typeof column.header === 'string' ? sentenceCase(column.header) : column.header}</dt><dd>{column.cell(item)}</dd>
                            </div>)}
                        </dl>}
                    </li>;
                })}
            </ul>;
    }

    // column preferences change nothing visible on a card
    const prefs = cardFields ? null : preferences;
    const tools = filter || pagination || prefs;
    // a list longer than a screen ends with its pager too, so the next page is not a scroll back up away
    const endPager = !!pagination && items.length > (cardFields ? 5 : 15);
    const selecting = !!phoneSelectionBar && !!cardFields && selectedItems.length > 0;
    return <div ref={root} className={cx('ui-table', `ui-table--${variant}`, selecting && 'ui-table--selecting', !filter && !!header && !!tools && !cardFields && 'ui-table--tools-beside', cardFields && 'ui-table--cards', wrapLines ? 'ui-table--wrap' : 'ui-table--nowrap', stripedRows && 'ui-table--striped', contentDensity === 'compact' && 'ui-table--compact')}>
        {header && <div className="ui-table__header">{header}</div>}
        {tools && <div className="ui-table__tools">
            <div className="ui-table__filter">{filter}</div>
            {(pagination || prefs) && <div className="ui-table__paging">{pagination}{prefs}</div>}
        </div>}
        {cards}
        {cardFields && endPager && <div className="ui-table__paging ui-table__paging--end">{pagination}</div>}
        {!cardFields && <div className={cx('ui-table__frame', overflowing && !atEnd && 'ui-table__frame--more')}><div ref={scroller} className={cx('ui-table__scroll', stickyHeader && 'ui-table__scroll--sticky', overflowing && 'ui-table__scroll--x')}
            tabIndex={overflowing ? 0 : -1} role={overflowing ? 'region' : undefined} aria-label={overflowing ? ariaLabels.tableLabel ?? 'Table' : undefined}>
            <table aria-label={ariaLabels.tableLabel} aria-busy={loading || undefined} role={expandableRows ? 'treegrid' : undefined} aria-multiselectable={selectionType === 'multi' || undefined}>
                <thead>
                <tr>
                    {selectionType && <th scope="col" className={cx('ui-table__select', stickyFirst && 'ui-table__sticky')}>
                        {selectionType === 'multi'
                            ? <TriState checked={allSelected} indeterminate={someSelected} disabled={selectable.length === 0 || loading}
                                label={ariaLabels.allItemsSelectionLabel?.({selectedItems}) ?? 'Select all rows'}
                                onChange={() => fire(onSelectionChange, {selectedItems: allSelected ? selectedItems.filter(item => !selectable.some(row => keyOf(trackBy, row) === keyOf(trackBy, item))) : [...selectedItems, ...selectable.filter(item => !isSelected(item))]})}/>
                            : <span className="ui-sr-only">{ariaLabels.selectionGroupLabel ?? 'Selection'}</span>}
                    </th>}
                    {columns.map((column, index) => {
                        const sortable = !!(column.sortingField || column.sortingComparator) && !column.sortingDisabled && !!onSortingChange;
                        const sorted = isSortedBy(column, sortingColumn);
                        const widthKey = column.id ?? String(index);
                        return <th key={column.id ?? index} scope="col" style={{width: widths[widthKey] ?? column.width, minWidth: column.minWidth, maxWidth: widths[widthKey] ? undefined : column.maxWidth}}
                            aria-sort={sorted ? (sortingDescending ? 'descending' : 'ascending') : sortable ? 'none' : undefined}
                            className={cx('ui-table__head', column.align && `ui-table__cell--${column.align}`, column.nowrap && 'ui-table__cell--nowrap', index === growIndex && 'ui-table__cell--grow', index === 0 && stickyFirst && 'ui-table__sticky', index === 0 && stickyFirst && selectionType && 'ui-table__sticky--after-select', index === lastIndex && index > 0 && stickyLast && 'ui-table__sticky-end')}>
                            {sortable
                                ? <button type="button" className={cx('ui-table__sort', sorted && 'ui-table__sort--active')} disabled={sortingDisabled}
                                    aria-label={column.ariaLabel?.({sorted, descending: !!sortingDescending, disabled: !!sortingDisabled})} onClick={() => sortBy(column)}>
                                    <span>{column.header}</span>
                                    <Icon name={sorted ? (sortingDescending ? 'arrow-down' : 'arrow-up') : 'sort'} size="small"/>
                                </button>
                                : column.header}
                            {column.headerInfo && <span className="ui-table__head-info">{column.headerInfo}</span>}
                            {resizableColumns && <ColumnResizer label={`Resize ${typeof column.header === 'string' ? column.header : `column ${index + 1}`}`}
                                width={widths[widthKey]} onResize={width => setWidths(previous => ({...previous, [widthKey]: width}))}/>}
                        </th>;
                    })}
                </tr>
                </thead>
                <tbody>{body}</tbody>
                {totalItem != null && !loading && !errorText && rows.length > 0 && <tfoot><tr>
                    {selectionType && <td className={cx('ui-table__select', stickyFirst && 'ui-table__sticky')}/>}
                    {columns.map((column, index) => {
                        const Cell = index === 0 ? 'th' : 'td';
                        return <Cell key={column.id ?? index} scope={index === 0 ? 'row' : undefined}
                            className={cx('ui-table__cell', column.align && `ui-table__cell--${column.align}`, index === 0 && stickyFirst && 'ui-table__sticky', index === 0 && stickyFirst && selectionType && 'ui-table__sticky--after-select', index === lastIndex && index > 0 && stickyLast && 'ui-table__sticky-end')}>
                            {column.cell(totalItem)}
                        </Cell>;
                    })}
                </tr></tfoot>}
            </table>
        </div></div>}
        {!cardFields && endPager && <div className="ui-table__paging ui-table__paging--end">{pagination}</div>}
        {footer && <div className="ui-table__footer">{footer}</div>}
    </div>;
}

/** Cards from the columns themselves: the row header (else the first column) is the title, the rest are fields. */
export function deriveCardColumns<T>(columns: ReadonlyArray<TableProps.ColumnDefinition<T>>): string[] | undefined {
    const ids = columns.filter(column => column.id != null && !column.cardHidden);
    if (ids.length === 0) return undefined;
    const title = ids.find(column => column.isRowHeader) ?? ids[0];
    return [title.id!, '', ...ids.filter(column => column !== title).map(column => column.id!)];
}

const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];
/** A loading cell holds about the room its column takes once loaded, so the frame does not jump when rows arrive. */
export function skeletonWidth<T>(column: TableProps.ColumnDefinition<T>): number {
    const given = [column.minWidth, column.width].find((value): value is number => typeof value === 'number');
    if (given != null) return Math.max(24, given - 28);
    return column.align === 'end' ? 56 : column.isRowHeader || column.grow ? 140 : 96;
}
const MIN_COLUMN = 60;
/** A drag handle on the header's right edge; arrows resize by 16px from the keyboard (window splitter pattern). */
function ColumnResizer({label, width, onResize}: {label: string; width?: number; onResize: (width: number) => void}) {
    const handle = useRef<HTMLSpanElement>(null);
    const current = () => width ?? Math.max(MIN_COLUMN, handle.current?.parentElement?.getBoundingClientRect().width ?? 0);
    return <span ref={handle} role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0} aria-valuenow={Math.round(current())} aria-valuemin={MIN_COLUMN}
        className="ui-table__resizer"
        onKeyDown={event => {
            const delta = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0;
            if (!delta) return;
            event.preventDefault();
            onResize(Math.max(MIN_COLUMN, current() + delta));
        }}
        onPointerDown={event => {
            event.preventDefault();
            const start = event.clientX, from = current();
            const move = (moved: PointerEvent) => onResize(Math.max(MIN_COLUMN, from + moved.clientX - start));
            const up = () => {
                window.removeEventListener('pointermove', move);
                window.removeEventListener('pointerup', up);
            };
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
        }}/>;
}

function TriState({checked, indeterminate, disabled, label, onChange}: {checked: boolean; indeterminate: boolean; disabled?: boolean; label: string; onChange: () => void}) {
    const box = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (box.current) box.current.indeterminate = indeterminate;
    }, [indeterminate]);
    return <input ref={box} type="checkbox" className="ui-check__box" checked={checked} disabled={disabled} aria-label={label} onChange={onChange}/>;
}

// --- Pagination ----------------------------------------------------------------------------------
export interface PaginationProps {
    currentPageIndex: number;
    pagesCount: number;
    openEnd?: boolean;
    disabled?: boolean;
    onChange?: NonCancelableEventHandler<{currentPageIndex: number}>;
    onNextPageClick?: NonCancelableEventHandler<{requestedPageAvailable: boolean; requestedPageIndex: number}>;
    onPreviousPageClick?: NonCancelableEventHandler<{requestedPageAvailable: boolean; requestedPageIndex: number}>;
    ariaLabels?: {nextPageLabel?: string; previousPageLabel?: string; pageLabel?: (page: number) => string; paginationLabel?: string};
}

/** Page numbers to show: first, last, and a window around the current page, with gaps as null. */
export function pageWindow(current: number, count: number, openEnd = false): (number | null)[] {
    const pages = new Set([1, count, current - 1, current, current + 1].filter(page => page >= 1 && page <= count));
    const sorted = [...pages].sort((a, b) => a - b);
    const out: (number | null)[] = [];
    sorted.forEach((page, index) => {
        if (index > 0 && page - sorted[index - 1] > 1) out.push(null);
        out.push(page);
    });
    if (openEnd) out.push(null);
    return out;
}

export function Pagination({currentPageIndex, pagesCount, openEnd, disabled, onChange, onNextPageClick, onPreviousPageClick, ariaLabels = {}}: PaginationProps) {
    const go = (page: number) => page !== currentPageIndex && fire(onChange, {currentPageIndex: page});
    const prev = () => {
        const requestedPageIndex = currentPageIndex - 1;
        fire(onPreviousPageClick, {requestedPageAvailable: requestedPageIndex >= 1, requestedPageIndex});
        if (requestedPageIndex >= 1) go(requestedPageIndex);
    };
    const next = () => {
        const requestedPageIndex = currentPageIndex + 1;
        const requestedPageAvailable = requestedPageIndex <= pagesCount;
        fire(onNextPageClick, {requestedPageAvailable, requestedPageIndex});
        if (requestedPageAvailable) go(requestedPageIndex);
    };
    // one page and nothing after it: there is nowhere to go, so there is no pager
    if (pagesCount <= 1 && currentPageIndex <= 1 && !openEnd) return null;
    return <nav className="ui-pagination" aria-label={ariaLabels.paginationLabel ?? 'Pages'}>
        <ul>
            <li><button type="button" className="ui-pagination__step" disabled={disabled || currentPageIndex <= 1} aria-label={ariaLabels.previousPageLabel ?? 'Previous page'} onClick={prev}><Icon name="angle-left"/></button></li>
            {pageWindow(currentPageIndex, pagesCount, openEnd).map((page, index) => <li key={page ?? `gap${index}`}>
                {page == null ? <span className="ui-pagination__gap" aria-hidden="true">…</span>
                    : <button type="button" className={cx('ui-pagination__page mono', page === currentPageIndex && 'ui-pagination__page--current')} disabled={disabled}
                        aria-current={page === currentPageIndex ? 'page' : undefined} aria-label={ariaLabels.pageLabel?.(page) ?? `Page ${page}`} onClick={() => go(page)}>{page}</button>}
            </li>)}
            <li><button type="button" className="ui-pagination__step" disabled={disabled || (!openEnd && currentPageIndex >= pagesCount)} aria-label={ariaLabels.nextPageLabel ?? 'Next page'} onClick={next}><Icon name="angle-right"/></button></li>
        </ul>
    </nav>;
}

// --- TextFilter ----------------------------------------------------------------------------------
export interface TextFilterProps {
    filteringText: string;
    onChange?: NonCancelableEventHandler<{filteringText: string}>;
    onDelayedChange?: NonCancelableEventHandler<{filteringText: string}>;
    filteringPlaceholder?: string;
    filteringAriaLabel?: string;
    countText?: string;
    disabled?: boolean;
    className?: string;
}

export function TextFilter({filteringText, onChange, onDelayedChange, filteringPlaceholder, filteringAriaLabel, countText, disabled, className}: TextFilterProps) {
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    return <div className={cx('ui-textfilter', className)} role="search">
        <Input type="search" value={filteringText} placeholder={filteringPlaceholder} ariaLabel={filteringAriaLabel ?? filteringPlaceholder ?? 'Filter'} disabled={disabled}
            onChange={({detail}) => {
                fire(onChange, {filteringText: detail.value});
                clearTimeout(timer.current);
                timer.current = setTimeout(() => fire(onDelayedChange, {filteringText: detail.value}), 200);
            }}/>
        {filteringText && countText && <span className="ui-textfilter__count mono" role="status">{countText}</span>}
    </div>;
}

// --- PropertyFilter (simplified: property, value, and/or) ----------------------------------------
export declare namespace PropertyFilterProps {
    type Operator = '=' | '!=' | ':' | '!:' | '<' | '<=' | '>' | '>=';
    interface Token {propertyKey?: string; operator: Operator; value: string}
    interface Query {tokens: ReadonlyArray<Token>; operation: 'and' | 'or'}
    interface FilteringProperty {key: string; propertyLabel: string; groupValuesLabel?: string; operators?: ReadonlyArray<Operator>; group?: string}
    interface FilteringOption {propertyKey: string; value: string; label?: string}
}
export interface PropertyFilterProps {
    query: PropertyFilterProps.Query;
    onChange?: NonCancelableEventHandler<PropertyFilterProps.Query>;
    filteringProperties: ReadonlyArray<PropertyFilterProps.FilteringProperty>;
    filteringOptions?: ReadonlyArray<PropertyFilterProps.FilteringOption>;
    disabled?: boolean;
    countText?: string;
    i18nStrings?: {filteringAriaLabel?: string; filteringPlaceholder?: string; operationAndText?: string; operationOrText?: string; clearFiltersText?: string; removeTokenButtonAriaLabel?: (token: PropertyFilterProps.Token) => string; [key: string]: unknown};
}

export function PropertyFilter({query, onChange, filteringProperties, filteringOptions = [], disabled, countText, i18nStrings = {}}: PropertyFilterProps) {
    const [property, setProperty] = useState('');
    const [value, setValue] = useState('');
    const listId = useId();
    const propertyOptions: SelectProps.Option[] = [{value: '', label: 'All properties'}, ...filteringProperties.map(p => ({value: p.key, label: p.propertyLabel}))];
    const labelOf = (key?: string) => filteringProperties.find(p => p.key === key)?.propertyLabel;
    const add = () => {
        if (!value.trim()) return;
        fire(onChange, {...query, tokens: [...query.tokens, {propertyKey: property || undefined, operator: property ? '=' : ':', value: value.trim()}]});
        setValue('');
    };
    return <div className="ui-propfilter">
        <div className="ui-propfilter__input">
            <Select options={propertyOptions} selectedOption={propertyOptions.find(o => o.value === property) ?? propertyOptions[0]} ariaLabel="Property" disabled={disabled}
                onChange={({detail}) => setProperty(detail.selectedOption.value ?? '')}/>
            <Input type="search" value={value} list={listId} disabled={disabled} placeholder={i18nStrings.filteringPlaceholder ?? 'Filter'} ariaLabel={i18nStrings.filteringAriaLabel ?? 'Filter value'}
                onChange={({detail}) => setValue(detail.value)} onKeyDown={({detail}) => detail.key === 'Enter' && add()}/>
            <datalist id={listId}>{filteringOptions.filter(o => !property || o.propertyKey === property).map(o => <option key={`${o.propertyKey}${o.value}`} value={o.value}>{o.label}</option>)}</datalist>
            <Button onClick={add} disabled={disabled || !value.trim()}>Add filter</Button>
        </div>
        {query.tokens.length > 0 && <div className="ui-propfilter__tokens">
            {query.tokens.length > 1 && <select className="ui-control ui-native-select" aria-label="Match" value={query.operation} disabled={disabled}
                onChange={event => fire(onChange, {...query, operation: event.target.value as 'and' | 'or'})}>
                <option value="and">{i18nStrings.operationAndText ?? 'and'}: all filters</option>
                <option value="or">{i18nStrings.operationOrText ?? 'or'}: any filter</option>
            </select>}
            <ul className="ui-tokens">
                {query.tokens.map((token, index) => <li key={index} className="ui-token">
                    <span>{token.propertyKey ? `${labelOf(token.propertyKey) ?? token.propertyKey} ${token.operator} ` : ''}<span className="mono">{token.value}</span></span>
                    <button type="button" className="ui-token__remove" disabled={disabled} aria-label={i18nStrings.removeTokenButtonAriaLabel?.(token) ?? `Remove filter ${token.value}`}
                        onClick={() => fire(onChange, {...query, tokens: query.tokens.filter((_, i) => i !== index)})}><Icon name="close" size="small"/></button>
                </li>)}
            </ul>
            <Button variant="inline-link" disabled={disabled} onClick={() => fire(onChange, {...query, tokens: []})}>{i18nStrings.clearFiltersText ?? 'Clear filters'}</Button>
            {countText && <span className="ui-textfilter__count mono" role="status">{countText}</span>}
        </div>}
    </div>;
}

// --- CollectionPreferences -----------------------------------------------------------------------
export declare namespace CollectionPreferencesProps {
    interface ContentDisplayItem {id: string; visible: boolean}
    interface Preferences<T = any> {
        pageSize?: number;
        wrapLines?: boolean;
        stripedRows?: boolean;
        contentDensity?: 'comfortable' | 'compact';
        visibleContent?: ReadonlyArray<string>;
        contentDisplay?: ReadonlyArray<ContentDisplayItem>;
        custom?: T;
    }
    interface PageSizePreference {title?: string; options: ReadonlyArray<{value: number; label?: string}>}
    interface VisibleContentPreference {title?: string; options: ReadonlyArray<{label?: string; options: ReadonlyArray<{id: string; label: string; editable?: boolean}>}>}
    interface ContentDisplayPreference {title?: string; description?: string; options: ReadonlyArray<{id: string; label: string; alwaysVisible?: boolean}>; [key: string]: unknown}
    interface WrapLinesPreference {label?: string; description?: string}
}
export interface CollectionPreferencesProps {
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    closeAriaLabel?: string;
    disabled?: boolean;
    preferences?: CollectionPreferencesProps.Preferences;
    onConfirm?: NonCancelableEventHandler<CollectionPreferencesProps.Preferences>;
    onCancel?: NonCancelableEventHandler;
    pageSizePreference?: CollectionPreferencesProps.PageSizePreference;
    visibleContentPreference?: CollectionPreferencesProps.VisibleContentPreference;
    contentDisplayPreference?: CollectionPreferencesProps.ContentDisplayPreference;
    wrapLinesPreference?: CollectionPreferencesProps.WrapLinesPreference;
}

export function CollectionPreferences({title = 'Preferences', confirmLabel = 'Confirm', cancelLabel = 'Cancel', closeAriaLabel, disabled, preferences = {}, onConfirm, onCancel,
    pageSizePreference, visibleContentPreference, contentDisplayPreference, wrapLinesPreference}: CollectionPreferencesProps) {
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState(preferences);
    const display = draft.contentDisplay ?? contentDisplayPreference?.options.map(option => ({id: option.id, visible: true})) ?? [];
    const move = (index: number, delta: number) => {
        const next = [...display];
        const [entry] = next.splice(index, 1);
        next.splice(index + delta, 0, entry);
        setDraft({...draft, contentDisplay: next});
    };
    const cancel = () => {
        setOpen(false);
        fire(onCancel, {});
    };
    return <>
        <Button variant="normal" iconName="settings" ariaLabel={title} disabled={disabled} onClick={() => {
            setDraft(preferences);
            setOpen(true);
        }}/>
        <Modal visible={open} header={title} closeAriaLabel={closeAriaLabel} onDismiss={cancel}
            footer={<div className="ui-modal__actions"><Button variant="link" onClick={cancel}>{cancelLabel}</Button><Button variant="primary" onClick={() => {
                setOpen(false);
                fire(onConfirm, draft);
            }}>{confirmLabel}</Button></div>}>
            <div className="ui-prefs">
                {pageSizePreference && <fieldset className="ui-prefs__section">
                    <legend>{pageSizePreference.title ?? 'Page size'}</legend>
                    <RadioGroup value={String(draft.pageSize ?? '')} items={pageSizePreference.options.map(option => ({value: String(option.value), label: option.label ?? `${option.value}`}))}
                        onChange={({detail}) => setDraft({...draft, pageSize: Number(detail.value)})}/>
                </fieldset>}
                {wrapLinesPreference && <fieldset className="ui-prefs__section">
                    <legend>Lines</legend>
                    <Checkbox checked={!!draft.wrapLines} description={wrapLinesPreference.description} onChange={({detail}) => setDraft({...draft, wrapLines: detail.checked})}>{wrapLinesPreference.label ?? 'Wrap lines'}</Checkbox>
                </fieldset>}
                {visibleContentPreference && <fieldset className="ui-prefs__section">
                    <legend>{visibleContentPreference.title ?? 'Columns'}</legend>
                    {visibleContentPreference.options.flatMap(group => group.options).map(option => {
                        const visible = draft.visibleContent?.includes(option.id) ?? true;
                        return <Checkbox key={option.id} checked={visible} disabled={option.editable === false}
                            onChange={({detail}) => {
                                const current = draft.visibleContent ?? visibleContentPreference.options.flatMap(group => group.options.map(o => o.id));
                                setDraft({...draft, visibleContent: detail.checked ? [...current, option.id] : current.filter(id => id !== option.id)});
                            }}>{option.label}</Checkbox>;
                    })}
                </fieldset>}
                {contentDisplayPreference && <fieldset className="ui-prefs__section">
                    <legend>{contentDisplayPreference.title ?? 'Columns'}</legend>
                    {contentDisplayPreference.description && <p className="ui-field__description">{contentDisplayPreference.description}</p>}
                    <ol className="ui-prefs__order">
                        {display.map((entry, index) => {
                            const option = contentDisplayPreference.options.find(o => o.id === entry.id);
                            if (!option) return null;
                            return <li key={entry.id}>
                                <Checkbox checked={entry.visible || !!option.alwaysVisible} disabled={option.alwaysVisible}
                                    onChange={({detail}) => setDraft({...draft, contentDisplay: display.map(item => item.id === entry.id ? {...item, visible: detail.checked} : item)})}>{option.label}</Checkbox>
                                <span className="ui-prefs__move">
                                    <Button variant="inline-icon" iconName="angle-up" ariaLabel={`Move ${option.label} up`} disabled={index === 0} onClick={() => move(index, -1)}/>
                                    <Button variant="inline-icon" iconName="angle-down" ariaLabel={`Move ${option.label} down`} disabled={index === display.length - 1} onClick={() => move(index, 1)}/>
                                </span>
                            </li>;
                        })}
                    </ol>
                </fieldset>}
            </div>
        </Modal>
    </>;
}

// --- useCollection: client-side filter, sort and page -------------------------------------------
export interface UseCollectionOptions<T> {
    filtering?: {filteringFunction?: (item: T, text: string, fields?: string[]) => boolean; fields?: string[]; empty?: ReactNode; noMatch?: ReactNode; defaultFilteringText?: string};
    sorting?: {defaultState?: TableProps.SortingState<T>};
    pagination?: {pageSize?: number; defaultPage?: number};
    selection?: {defaultSelectedItems?: ReadonlyArray<T>; trackBy?: TableProps.TrackBy<T>};
}

export const defaultComparator = (a: unknown, b: unknown): number => {
    if (a == null) return b == null ? 0 : -1;
    if (b == null) return 1;
    if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
    return a < b ? -1 : a > b ? 1 : 0;
};

const defaultFilter = <T, >(item: T, text: string, fields?: string[]) => {
    const needle = text.toLowerCase();
    const record = item as Record<string, unknown>;
    return (fields ?? Object.keys(record)).some(field => {
        const value = record[field];
        return (typeof value === 'string' || typeof value === 'number') && String(value).toLowerCase().includes(needle);
    });
};

export function useCollection<T>(allItems: ReadonlyArray<T>, options: UseCollectionOptions<T> = {}) {
    const {filtering, sorting, pagination, selection} = options;
    const [filteringText, setFiltering] = useState(filtering?.defaultFilteringText ?? '');
    const [sortingState, setSorting] = useState<TableProps.SortingState<T> | undefined>(sorting?.defaultState);
    const [currentPage, setCurrentPage] = useState(pagination?.defaultPage ?? 1);
    const [selectedItems, setSelectedItems] = useState<ReadonlyArray<T>>(selection?.defaultSelectedItems ?? []);

    const filtered = useMemo(() => !filtering || !filteringText ? allItems
        : allItems.filter(item => (filtering.filteringFunction ?? defaultFilter)(item, filteringText, filtering.fields)), [allItems, filtering, filteringText]);
    const sorted = useMemo(() => {
        const column = sortingState?.sortingColumn;
        if (!sorting || !column || (!column.sortingField && !column.sortingComparator)) return filtered;
        const compare = column.sortingComparator ?? ((a: T, b: T) => defaultComparator((a as Record<string, unknown>)[column.sortingField!], (b as Record<string, unknown>)[column.sortingField!]));
        const direction = sortingState.isDescending ? -1 : 1;
        return [...filtered].sort((a, b) => compare(a, b) * direction);
    }, [filtered, sorting, sortingState]);
    const pageSize = pagination?.pageSize ?? 10;
    const pagesCount = pagination ? Math.max(1, Math.ceil(sorted.length / pageSize)) : 1;
    const page = Math.min(currentPage, pagesCount);
    const items = pagination ? sorted.slice((page - 1) * pageSize, page * pageSize) : sorted;

    const actions = {
        setFiltering: (text: string) => {
            setFiltering(text);
            setCurrentPage(1);
        },
        setSorting: (state: TableProps.SortingState<T>) => {
            setSorting(state);
            setCurrentPage(1);
        },
        setCurrentPage,
        setSelectedItems
    };
    return {
        items,
        allPageItems: sorted,
        filteredItemsCount: filtering ? filtered.length : undefined,
        actions,
        collectionProps: {
            ...(sorting ? {sortingColumn: sortingState?.sortingColumn, sortingDescending: sortingState?.isDescending, onSortingChange: ({detail}: {detail: TableProps.SortingState<T>}) => actions.setSorting(detail)} : {}),
            ...(filtering ? {empty: allItems.length === 0 ? filtering.empty : filtering.noMatch} : {}),
            ...(selection ? {selectedItems: [...selectedItems], onSelectionChange: ({detail}: {detail: TableProps.SelectionChangeDetail<T>}) => setSelectedItems(detail.selectedItems), trackBy: selection.trackBy} : {})
        },
        filterProps: {filteringText, onChange: ({detail}: {detail: {filteringText: string}}) => actions.setFiltering(detail.filteringText)},
        paginationProps: {currentPageIndex: page, pagesCount, onChange: ({detail}: {detail: {currentPageIndex: number}}) => setCurrentPage(detail.currentPageIndex)}
    };
}
