import React, {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {Box, Button, Header, Icon, Input, Pagination, Table, useCollection, usePhone} from "../../ui";
import type {IconName, TableProps} from "../../ui";
import {storageSize} from "./storage-usage";

/** A directory listing rendered as a kit table. ListFiles returns a whole directory in one
 * response, so the row count is bounded by client-side pagination rather than virtualization:
 * filtering and sorting still run over every entry, only a page of them reaches the DOM. */

export const FILE_BROWSER_PAGE_SIZE = 100

// Two clicks on the same row inside this window open it. Matches the OS default
// so a deliberate double-click registers and two separate clicks do not.
const DOUBLE_CLICK_MS = 400

export interface FileBrowserEntry {
    id: string
    name: string
    isDir?: boolean
    isHidden?: boolean
    modDate?: string
    size?: number
    /** True when a folder's size comes from a partial scan (lower bound). */
    sizePartial?: boolean
    /** True when a folder's size is an analytics estimate rather than a live walk. */
    sizeEstimated?: boolean
    /** True when the folder cannot be read to compute its size. */
    sizeUnreadable?: boolean
    path?: string
}

export interface FileBrowserMenuItem {
    id: string
    text: string
    onClick: () => void
}

export interface FileBrowserTableProps {
    title: string
    entries: FileBrowserEntry[]
    selectedEntries: FileBrowserEntry[]
    onSelectionChange: (entries: FileBrowserEntry[]) => void
    onOpen: (entry: FileBrowserEntry) => void
    /** Called before the context menu opens, so the page can fix the selection. */
    onContextMenu: (entry: FileBrowserEntry) => void
    menuItems: FileBrowserMenuItem[]
    actions: React.ReactNode
    path?: React.ReactNode
    loading?: boolean
    showHiddenFiles?: boolean
    /** Replaces the empty message when the listing failed, so a failure never reads as an empty folder. */
    emptyText?: string
    /** What an empty list is called. */
    emptyLabel?: string
    /** What to do about an empty list, under its label. */
    emptyAction?: React.ReactNode
    filterLabel?: string
    /** The folder on show. Search text belongs to one folder and is dropped when this changes. */
    filterScope?: string
    onShowHiddenFiles?: () => void
}

const ICONS_BY_EXTENSION: {[extension: string]: IconName} = {
    bash: 'file-code', c: 'file-code', cfg: 'file-code', conf: 'file-code', cpp: 'file-code', cs: 'file-code',
    css: 'file-code', go: 'file-code', h: 'file-code', hpp: 'file-code', html: 'file-code', ini: 'file-code',
    java: 'file-code', js: 'file-code', json: 'file-code', jsx: 'file-code', php: 'file-code', pl: 'file-code',
    py: 'file-code', r: 'file-code', rb: 'file-code', rs: 'file-code', sh: 'file-code', sql: 'file-code',
    toml: 'file-code', ts: 'file-code', tsx: 'file-code', xml: 'file-code', yaml: 'file-code', yml: 'file-code',
    log: 'file-lines', md: 'file-lines', rst: 'file-lines', txt: 'file-lines',
    csv: 'file-csv', tsv: 'file-csv',
    xls: 'file-excel', xlsx: 'file-excel',
    doc: 'file-word', docx: 'file-word',
    ppt: 'file-powerpoint', pptx: 'file-powerpoint',
    pdf: 'file-pdf',
    bmp: 'file-image', gif: 'file-image', jpeg: 'file-image', jpg: 'file-image', png: 'file-image',
    svg: 'file-image', tif: 'file-image', tiff: 'file-image', webp: 'file-image',
    '7z': 'file-zipper', bz2: 'file-zipper', gz: 'file-zipper', rar: 'file-zipper', tar: 'file-zipper',
    tgz: 'file-zipper', xz: 'file-zipper', zip: 'file-zipper',
    aac: 'file-audio', flac: 'file-audio', mp3: 'file-audio', ogg: 'file-audio', wav: 'file-audio',
    avi: 'file-video', mkv: 'file-video', mov: 'file-video', mp4: 'file-video', webm: 'file-video'
}

export function entryIcon(entry: FileBrowserEntry): IconName {
    if (entry.isDir) {
        return 'folder'
    }
    const dot = entry.name.lastIndexOf('.')
    if (dot <= 0 || dot === entry.name.length - 1) {
        return 'file'
    }
    return ICONS_BY_EXTENSION[entry.name.substring(dot + 1).toLowerCase()] ?? 'file'
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']

export function formatFileSize(bytes?: number): string {
    if (bytes == null || Number.isNaN(bytes) || bytes < 0) {
        return ''
    }
    let unit = 0
    let value = bytes
    while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
        value = value / 1024
        unit += 1
    }
    return `${unit === 0 ? value : value.toFixed(1)} ${SIZE_UNITS[unit]}`
}

// Date and time in the viewer's locale and timezone, one fixed shape for every row.
const MODIFIED_FORMAT = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
})

export function formatModifiedDate(modDate?: string): string {
    if (modDate == null) {
        return ''
    }
    const parsed = new Date(modDate)
    return Number.isNaN(parsed.getTime()) ? '' : MODIFIED_FORMAT.format(parsed)
}

// a phone card's second line: the day this year, the year added before that, the time today
const SHORT_DAY = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'})
const SHORT_DATE = new Intl.DateTimeFormat(undefined, {year: 'numeric', month: 'short', day: 'numeric'})
const SHORT_TIME = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'})

export function formatShortModified(modDate?: string, now: Date = new Date()): string {
    if (modDate == null) {
        return ''
    }
    const parsed = new Date(modDate)
    if (Number.isNaN(parsed.getTime())) {
        return ''
    }
    if (parsed.toDateString() === now.toDateString()) {
        return SHORT_TIME.format(parsed)
    }
    return (parsed.getFullYear() === now.getFullYear() ? SHORT_DAY : SHORT_DATE).format(parsed)
}

/** Shown when a folder's size has not been measured yet. */
export const NO_SIZE = "\u2013"

/**
 * Formats the displayed size text for a file or folder entry.
 * Folders with unknown size show NO_SIZE; partial and estimated folder sizes note it briefly.
 */
export function formatEntrySize(entry: FileBrowserEntry): string {
    if (!entry.isDir) {
        return formatFileSize(entry.size)
    }
    if (entry.sizeUnreadable) {
        return "No access"
    }
    if (entry.size == null) {
        return NO_SIZE
    }
    const formatted = storageSize(entry.size)
    if (entry.sizePartial) {
        return `At least ${formatted}`
    }
    if (entry.sizeEstimated) {
        return `~${formatted}`
    }
    return formatted
}

function sizeTitle(entry: FileBrowserEntry): string | undefined {
    if (!entry.isDir) {
        return undefined
    }
    if (entry.sizeUnreadable) {
        return "You do not have permission to read this folder's size"
    }
    if (entry.size == null) {
        return "Folder size not measured yet"
    }
    if (entry.sizePartial) {
        return `Partial scan: at least ${storageSize(entry.size)}`
    }
    if (entry.sizeEstimated) {
        return `Estimated from storage analytics: about ${storageSize(entry.size)}`
    }
    return undefined
}

function modifiedTime(entry: FileBrowserEntry): number {
    if (entry.modDate == null) {
        return 0
    }
    const parsed = new Date(entry.modDate)
    return Number.isNaN(parsed.getTime()) ? 0 : parsed.getTime()
}

/** Favourites can repeat a file id across directories, so key on the path first. */
export function entryKey(entry: FileBrowserEntry): string {
    return entry.path ?? entry.id
}

// One collator: localeCompare with options builds its own on every call, in a folder of 100k names.
const NAME_COLLATOR = new Intl.Collator(undefined, {sensitivity: 'base'})

/** Case-insensitive, as the previous component was. */
function compareNames(a: FileBrowserEntry, b: FileBrowserEntry): number {
    return NAME_COLLATOR.compare(a.name, b.name)
}

/** Long enough to skip filtering a huge folder on every keystroke, short enough not to feel slow. */
const FILTER_DELAY_MS = 150

const COLUMN_DEFINITIONS: TableProps.ColumnDefinition<FileBrowserEntry>[] = [
    {
        id: 'name',
        header: 'Name',
        isRowHeader: true,
        // Directories are grouped ahead of files by sortEntries, not here.
        sortingComparator: compareNames,
        cell: (entry) => (
            <span className="soca-file-browser-name">
                <Icon name={entryIcon(entry)}/>
                <span className="soca-file-browser-name-text">{entry.name}</span>
            </span>
        )
    },
    {
        id: 'modDate',
        header: 'Last modified',
        width: 220,
        sortingComparator: (a, b) => modifiedTime(a) - modifiedTime(b),
        cell: (entry) => <span className="mono">{formatModifiedDate(entry.modDate)}</span>
    },
    {
        id: "size",
        header: "Size",
        width: 140,
        nowrap: true,
        sortingComparator: (a, b) => (a.size ?? -1) - (b.size ?? -1),
        align: "end",
        cell: (entry) => (
            <span className="mono" title={sizeTitle(entry)}>
                {formatEntrySize(entry)}
            </span>
        )
    }
]

const TABLE_COLUMNS = COLUMN_DEFINITIONS.map((column) => column.id ?? "")

/** The second line of a phone card: when, and how big (including measured folder sizes). */
export function cardDetail(entry: FileBrowserEntry): string {
    const sizeText = entry.isDir
        ? (entry.size != null || entry.sizeUnreadable ? formatEntrySize(entry) : "")
        : formatFileSize(entry.size)
    return [formatShortModified(entry.modDate), sizeText].filter(Boolean).join(" \u00b7 ")
}

/** Directories first, then files, and inside each group whichever column the user chose. The grouping
 * is applied before the column comparator and is not reversed by a descending sort, so folders stay
 * together at the top under every column and in both directions, like a desktop file manager. */
export function sortEntries(
    entries: FileBrowserEntry[],
    column: {sortingComparator?: (a: FileBrowserEntry, b: FileBrowserEntry) => number} | undefined,
    isDescending: boolean
): FileBrowserEntry[] {
    const comparator = column?.sortingComparator
    return [...entries].sort((a, b) => {
        const grouped = (a.isDir ? 0 : 1) - (b.isDir ? 0 : 1)
        if (grouped !== 0) {
            return grouped
        }
        const within = comparator == null ? 0 : comparator(a, b)
        if (within !== 0) {
            return isDescending ? -within : within
        }
        // Whatever the column cannot separate (every directory, when sorting
        // by size) is ordered by name rather than by however the API happened
        // to return it.
        return compareNames(a, b)
    })
}

function FileBrowserTable(props: FileBrowserTableProps) {

    const phone = usePhone()
    const [menuPosition, setMenuPosition] = useState<{x: number, y: number} | null>(null)
    const menuRef = useRef<HTMLDivElement | null>(null)
    // onRowClick carries no native event, so the modifier state is read off the
    // click as it passes the wrapper on the way down.
    const modifiers = useRef<{range: boolean, toggle: boolean}>({range: false, toggle: false})
    const lastClick = useRef<{key: string, at: number} | null>(null)
    // The anchor for Shift-range selection, keyed on the entry rather than a row index so a directory
    // change, a re-sort, a re-page or a filter collapses the next Shift-click to a plain single click.
    const lastSelectedKey = useRef<string | null>(null)

    const showHiddenFiles = props.showHiddenFiles === true
    const visibleEntries = useMemo(
        () => (showHiddenFiles ? props.entries : props.entries.filter((entry) => !entry.isHidden)),
        [props.entries, showHiddenFiles]
    )

    // Sorting is not left to useCollection: it negates the whole comparator for
    // a descending sort, which would send the directories to the bottom.
    const [sorting, setSorting] = useState<{column: TableProps.ColumnDefinition<FileBrowserEntry>, isDescending: boolean}>({
        column: COLUMN_DEFINITIONS[0],
        isDescending: false
    })
    const sortedEntries = useMemo(
        () => sortEntries(visibleEntries, sorting.column, sorting.isDescending),
        [visibleEntries, sorting]
    )

    // allPageItems is every entry that passes the current filter, across all pages. items is only
    // the page slice Cloudscape renders as rows.
    const {items, allPageItems, collectionProps, filterProps, paginationProps, filteredItemsCount, actions} = useCollection(sortedEntries, {
        filtering: {
            filteringFunction: (entry, filteringText) =>
                entry.name.toLowerCase().includes(filteringText.trim().toLowerCase())
        },
        pagination: {pageSize: FILE_BROWSER_PAGE_SIZE}
    })

    const [filterInput, setFilterInput] = useState('')
    const clearFilter = () => {
        setFilterInput('')
        actions.setFiltering('')
    }
    useEffect(clearFilter, [props.filterScope]) // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        const timer = setTimeout(() => actions.setFiltering(filterInput), FILTER_DELAY_MS)
        return () => clearTimeout(timer)
    }, [filterInput]) // eslint-disable-line react-hooks/exhaustive-deps

    const emptyContent = () => {
        const filterText = filterProps.filteringText.trim()
        if (props.emptyText != null) {
            return <Box textAlign="center" color="inherit">{props.emptyText}</Box>
        }
        if (filterText.length > 0) {
            return (
                <Box textAlign="center" color="inherit">
                    <Box padding={{bottom: 'xs'}} color="inherit">No names here match "{filterText}".</Box>
                    <Button onClick={clearFilter}>Clear</Button>
                </Box>
            )
        }
        if (props.entries.length > 0 && props.onShowHiddenFiles != null) {
            return (
                <Box textAlign="center" color="inherit">
                    <Box padding={{bottom: 'xs'}} color="inherit">Only hidden files here.</Box>
                    <Button onClick={props.onShowHiddenFiles}>Show hidden files</Button>
                </Box>
            )
        }
        return <Box textAlign="center" color="inherit">
            <Box padding={props.emptyAction ? {bottom: 'xs'} : undefined} color="inherit">{props.emptyLabel ?? 'This folder is empty.'}</Box>
            {props.emptyAction && <div className="idea-files-empty-actions">{props.emptyAction}</div>}
        </Box>
    }

    const closeMenu = useCallback(() => setMenuPosition(null), [])

    // A phone shows cards with no row to click: tapping a name opens a folder or selects a file.
    // The card-only columns are never among the table's visible columns.
    const columnDefinitions: TableProps.ColumnDefinition<FileBrowserEntry>[] = [
        ...COLUMN_DEFINITIONS,
        {
            id: 'cardName',
            header: 'Name',
            cell: (entry) => (
                <button type="button" className="soca-file-browser-name soca-file-browser-card-open"
                        onClick={() => (entry.isDir ? props.onOpen(entry) : props.onSelectionChange([entry]))}>
                    <Icon name={entryIcon(entry)}/>
                    <span className="soca-file-browser-name-text">{entry.name}</span>
                </button>
            )
        },
        {id: 'cardDetail', header: 'Details', cell: cardDetail}
    ]

    useEffect(() => {
        if (menuPosition == null) {
            return
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                closeMenu()
            }
        }
        const onPointerDown = (event: MouseEvent) => {
            if (menuRef.current != null && !menuRef.current.contains(event.target as Node)) {
                closeMenu()
            }
        }
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('mousedown', onPointerDown)
        window.addEventListener('resize', closeMenu)
        menuRef.current?.querySelector('button')?.focus()
        return () => {
            document.removeEventListener('keydown', onKeyDown)
            document.removeEventListener('mousedown', onPointerDown)
            window.removeEventListener('resize', closeMenu)
        }
    }, [menuPosition, closeMenu])

    const onRowClick = (item: FileBrowserEntry, rowIndex: number) => {
        const key = entryKey(item)
        const now = Date.now()
        const previous = lastClick.current
        lastClick.current = {key: key, at: now}
        if (previous != null && previous.key === key && now - previous.at < DOUBLE_CLICK_MS) {
            lastClick.current = null
            props.onOpen(item)
            return
        }
        if (modifiers.current.range && lastSelectedKey.current != null) {
            const anchorIndex = items.findIndex((entry) => entryKey(entry) === lastSelectedKey.current)
            if (anchorIndex !== -1) {
                const from = Math.min(anchorIndex, rowIndex)
                const to = Math.max(anchorIndex, rowIndex)
                props.onSelectionChange(items.slice(from, to + 1))
                return
            }
            // Anchor is gone from the current page: fall through to a plain
            // single click on the row that was actually clicked.
        }
        lastSelectedKey.current = key
        if (modifiers.current.toggle) {
            const selected = props.selectedEntries.some((entry) => entryKey(entry) === key)
            props.onSelectionChange(
                selected ? props.selectedEntries.filter((entry) => entryKey(entry) !== key) : [...props.selectedEntries, item]
            )
            return
        }
        props.onSelectionChange([item])
    }

    // the header checkbox reaches every page, which is easy to miss from the one on screen
    const allPagesSelected = paginationProps.pagesCount > 1 && props.selectedEntries.length === allPageItems.length

    const summary = () => {
        // Counts the whole filtered directory, matching what the header checkbox and Ctrl+A
        // select, rather than only what is on screen.
        const total = filteredItemsCount ?? visibleEntries.length
        if (props.selectedEntries.length === 0) {
            return `(${total})`
        }
        return `(${props.selectedEntries.length}/${total})`
    }

    /** Widens a header checkbox event to the whole filtered directory. The header checkbox and a row
     * checkbox arrive through the same event and the table does not distinguish them: a row checkbox
     * flips one item, while the header checkbox flips every item it rendered (`items`, the current
     * page) at once. An event that completes or empties an already fully selected page is therefore
     * treated as the header control. A single click that happens to complete or empty a full page
     * reads the same way, which is rare at a page size of 100 rows; telling the two apart would need
     * an explicit click-source flag. */
    const onCheckboxSelectionChange = (nextSelection: FileBrowserEntry[]) => {
        if (items.length === 0) {
            props.onSelectionChange(nextSelection)
            return
        }
        const previousKeys = new Set(props.selectedEntries.map(entryKey))
        const nextKeys = new Set(nextSelection.map(entryKey))
        const wasPageFullySelected = items.every((entry) => previousKeys.has(entryKey(entry)))
        const isPageFullySelectedNow = items.every((entry) => nextKeys.has(entryKey(entry)))
        const isPageFullyClearedNow = items.every((entry) => !nextKeys.has(entryKey(entry)))
        if (!wasPageFullySelected && isPageFullySelectedNow) {
            props.onSelectionChange([...allPageItems])
        } else if (wasPageFullySelected && isPageFullyClearedNow) {
            props.onSelectionChange([])
        } else {
            props.onSelectionChange(nextSelection)
        }
    }

    // Ctrl/Cmd+A selects the whole filtered directory and Escape clears the selection, the keyboard
    // equivalents of the header checkbox. Both apply only while focus is inside the table, so typing
    // in the search box or using the toolbar is unaffected.
    const onTableKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if ((event.target as HTMLElement).closest('table') == null) {
            return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault()
            props.onSelectionChange([...allPageItems])
        } else if (event.key === 'Escape' && menuPosition == null) {
            props.onSelectionChange([])
        }
    }

    return (
        <div
            className="soca-file-browser"
            onClickCapture={(event) => {
                modifiers.current = {range: event.shiftKey, toggle: event.ctrlKey || event.metaKey}
            }}
            onKeyDown={onTableKeyDown}
        >
            {props.path}
            <Table
                {...collectionProps}
                variant="container"
                loading={props.loading}
                loadingText="Loading files"
                empty={emptyContent()}
                trackBy={entryKey}
                items={items}
                columnDefinitions={columnDefinitions}
                visibleColumns={TABLE_COLUMNS}
                cardColumns={phone ? ['cardName', 'cardDetail'] : undefined}
                sortingColumn={sorting.column}
                sortingDescending={sorting.isDescending}
                onSortingChange={(event) => {
                    setSorting({
                        column: event.detail.sortingColumn as TableProps.ColumnDefinition<FileBrowserEntry>,
                        isDescending: event.detail.isDescending === true
                    })
                    actions.setCurrentPage(1)
                }}
                selectionType="multi"
                phoneSelectionBar
                selectedItems={props.selectedEntries}
                onSelectionChange={(event) => onCheckboxSelectionChange([...event.detail.selectedItems])}
                onRowClick={(event) => onRowClick(event.detail.item, event.detail.rowIndex)}
                onRowContextMenu={(event) => {
                    event.preventDefault()
                    props.onContextMenu(event.detail.item)
                    setMenuPosition({x: event.detail.clientX, y: event.detail.clientY})
                }}
                ariaLabels={{
                    selectionGroupLabel: 'File selection',
                    allItemsSelectionLabel: () => 'Select all',
                    itemSelectionLabel: (data, entry) => `Select ${entry.name}`,
                    tableLabel: props.title
                }}
                header={
                    <Header
                        counter={summary()}
                        actions={props.actions}
                        description={allPagesSelected ? `All ${allPageItems.length.toLocaleString()} in this view are selected, not just this page.` : undefined}
                    >
                        {props.title}
                    </Header>
                }
                filter={
                    <div className="soca-file-browser-filter">
                        <Input
                            value={filterInput}
                            placeholder={props.filterLabel ?? 'Filter this folder by name'}
                            type="text"
                            ariaLabel={props.filterLabel ?? 'Filter this folder by name'}
                            onChange={(event) => setFilterInput(event.detail.value)}
                        />
                        <span className="soca-file-browser-filter-count">
                            {filterProps.filteringText.trim().length > 0 ? `${filteredItemsCount ?? 0} matches` : ''}
                        </span>
                    </div>
                }
                pagination={paginationProps.pagesCount > 1 ? <Pagination {...paginationProps}/> : undefined}
            />
            {menuPosition != null && props.menuItems.length > 0 && (
                <div
                    ref={menuRef}
                    role="menu"
                    aria-label={`${props.title} actions`}
                    className="soca-file-browser-menu"
                    style={{left: `${menuPosition.x}px`, top: `${menuPosition.y}px`}}
                >
                    {props.menuItems.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            role="menuitem"
                            className="soca-file-browser-menu-item"
                            onClick={() => {
                                closeMenu()
                                item.onClick()
                            }}
                        >
                            {item.text}
                        </button>
                    ))}
                </div>
            )}
        </div>
    )
}

export default FileBrowserTable
