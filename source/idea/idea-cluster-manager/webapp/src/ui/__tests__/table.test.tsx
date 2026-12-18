import React from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {pageWindow, Pagination, skeletonWidth, Table, TableProps, useCollection} from '../table';

interface Job {id: string; owner: string; cost: number}
const JOBS: Job[] = [{id: 'j1', owner: 'kim', cost: 30}, {id: 'j2', owner: 'ana', cost: 10}, {id: 'j3', owner: 'lee', cost: 20}];
const COLUMNS: TableProps.ColumnDefinition<Job>[] = [
    {id: 'id', header: 'Job', cell: job => job.id, isRowHeader: true},
    {id: 'owner', header: 'Owner', cell: job => job.owner, sortingField: 'owner'},
    {id: 'cost', header: 'Cost', cell: job => `$${job.cost}`, sortingField: 'cost', align: 'end'}
];
const rowIds = () => screen.getAllByRole('row').slice(1).map(row => within(row).getAllByRole('rowheader')[0].textContent);

function ClientSorted() {
    const {items, collectionProps} = useCollection(JOBS, {sorting: {}});
    return <Table {...collectionProps} items={items} columnDefinitions={COLUMNS} ariaLabels={{tableLabel: 'Jobs'}}/>;
}

describe('Table', () => {
    it('repeats its pager under a list longer than a screen, and only then', () => {
        const many = Array.from({length: 16}, (_, index) => ({id: `j${index}`, owner: 'kim', cost: index}));
        const pager = <Pagination currentPageIndex={1} pagesCount={2}/>;
        const {rerender} = render(<Table items={many} columnDefinitions={COLUMNS} pagination={pager}/>);
        expect(screen.getAllByRole('button', {name: /next page/i})).toHaveLength(2);
        rerender(<Table items={JOBS} columnDefinitions={COLUMNS} pagination={pager}/>);
        expect(screen.getAllByRole('button', {name: /next page/i})).toHaveLength(1);
    });

    it('gives a loading cell its column\'s room, so the frame holds when rows arrive', () => {
        expect(skeletonWidth({header: 'Name', cell: () => '', width: 200})).toBe(172);
        expect(skeletonWidth({header: 'Cost', cell: () => '', align: 'end'})).toBe(56);
        expect(skeletonWidth({header: 'Name', cell: () => '', isRowHeader: true})).toBe(140);
    });

    it('sorts on the client through useCollection, toggling direction, with aria-sort', async () => {
        const user = userEvent.setup();
        render(<ClientSorted/>);
        expect(rowIds()).toEqual(['j1', 'j2', 'j3']);
        await user.click(screen.getByRole('button', {name: 'Cost'}));
        expect(rowIds()).toEqual(['j2', 'j3', 'j1']);
        expect(screen.getByRole('columnheader', {name: 'Cost'})).toHaveAttribute('aria-sort', 'ascending');
        await user.click(screen.getByRole('button', {name: 'Cost'}));
        expect(rowIds()).toEqual(['j1', 'j3', 'j2']);
        expect(screen.getByRole('columnheader', {name: 'Cost'})).toHaveAttribute('aria-sort', 'descending');
        expect(screen.getByRole('columnheader', {name: 'Owner'})).toHaveAttribute('aria-sort', 'none');
    });

    it('leaves server-sorted rows in the given order and only reports the request', async () => {
        const user = userEvent.setup();
        const onSortingChange = vi.fn();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} sortingColumn={{sortingField: 'owner'}} sortingDescending={false}
            onSortingChange={({detail}) => onSortingChange(detail.sortingColumn.sortingField, detail.isDescending)}/>);
        await user.click(screen.getByRole('button', {name: 'Owner'}));
        expect(onSortingChange).toHaveBeenCalledWith('owner', true);
        expect(rowIds()).toEqual(['j1', 'j2', 'j3']);
    });

    it('selects rows singly and all at once, skipping disabled rows', async () => {
        const user = userEvent.setup();
        const onSelectionChange = vi.fn();
        const {rerender} = render(<Table items={JOBS} columnDefinitions={COLUMNS} trackBy="id" selectionType="multi" selectedItems={[]}
            isItemDisabled={job => job.id === 'j3'} onSelectionChange={({detail}) => onSelectionChange(detail.selectedItems.map(job => job.id))}
            ariaLabels={{itemSelectionLabel: (_, job) => `Select ${job.id}`, allItemsSelectionLabel: () => 'Select all jobs'}}/>);
        await user.click(screen.getByRole('checkbox', {name: 'Select j2'}));
        expect(onSelectionChange).toHaveBeenLastCalledWith(['j2']);
        await user.click(screen.getByRole('checkbox', {name: 'Select all jobs'}));
        expect(onSelectionChange).toHaveBeenLastCalledWith(['j1', 'j2']);
        expect(screen.getByRole('checkbox', {name: 'Select j3'})).toBeDisabled();
        rerender(<Table items={JOBS} columnDefinitions={COLUMNS} trackBy="id" selectionType="multi" selectedItems={[JOBS[0]]}
            ariaLabels={{allItemsSelectionLabel: () => 'Select all jobs'}}/>);
        expect((screen.getByRole('checkbox', {name: 'Select all jobs'}) as HTMLInputElement).indeterminate).toBe(true);
        expect(screen.getAllByRole('row')[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('single selection uses radios', async () => {
        const user = userEvent.setup();
        const onSelectionChange = vi.fn();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} trackBy="id" selectionType="single" selectedItems={[]}
            onSelectionChange={({detail}) => onSelectionChange(detail.selectedItems.map(job => job.id))}/>);
        await user.click(screen.getAllByRole('radio')[2]);
        expect(onSelectionChange).toHaveBeenCalledWith(['j3']);
    });

    it('picks a row from anywhere in its selection cell, not only the control', async () => {
        const user = userEvent.setup();
        const onSelectionChange = vi.fn();
        const {container} = render(<Table items={JOBS} columnDefinitions={COLUMNS} trackBy="id" selectionType="single" selectedItems={[]}
            onSelectionChange={({detail}) => onSelectionChange(detail.selectedItems.map(job => job.id))}/>);
        await user.click(container.querySelectorAll('tbody .ui-table__hit')[1] as HTMLElement);
        expect(onSelectionChange).toHaveBeenCalledWith(['j2']);
    });

    it('shows loading, error and empty slots instead of rows', () => {
        const {rerender} = render(<Table items={JOBS} columnDefinitions={COLUMNS} loading loadingText="Loading jobs"/>);
        expect(screen.getByText('Loading jobs')).toBeInTheDocument();
        expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
        rerender(<Table items={JOBS} columnDefinitions={COLUMNS} errorText="Could not load jobs"/>);
        expect(screen.getByText('Could not load jobs')).toBeInTheDocument();
        rerender(<Table items={[]} columnDefinitions={COLUMNS} empty="No jobs yet"/>);
        expect(screen.getByText('No jobs yet')).toBeInTheDocument();
    });

    it('loads as skeleton rows at row height, with the loading text for screen readers only', () => {
        const {container} = render(<Table items={JOBS} columnDefinitions={COLUMNS} loading loadingText="Loading jobs"/>);
        expect(container.querySelectorAll('tbody tr')).toHaveLength(6);
        expect(container.querySelectorAll('tbody .ui-table__skeleton')).toHaveLength(6 * COLUMNS.length);
        expect(screen.getByRole('status')).toHaveTextContent('Loading jobs');
    });

    it('gives the spare width to the grow column, else the row header, and keeps end-aligned cells on one line', () => {
        const {container, rerender} = render(<Table items={JOBS} columnDefinitions={COLUMNS}/>);
        const heads = () => Array.from(container.querySelectorAll('thead th')).map(th => th.classList.contains('ui-table__cell--grow'));
        expect(heads()).toEqual([true, false, false]);
        rerender(<Table items={JOBS} columnDefinitions={COLUMNS.map(column => column.id === 'owner' ? {...column, grow: true} : column)}/>);
        expect(heads()).toEqual([false, true, false]);
        expect(screen.getByRole('columnheader', {name: 'Cost'})).toHaveClass('ui-table__cell--end');
    });

    it('hides columns from visibleColumns and opens rows with Enter', async () => {
        const user = userEvent.setup();
        const onRowClick = vi.fn();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} visibleColumns={['id', 'cost']} onRowClick={({detail}) => onRowClick(detail.item.id)}/>);
        expect(screen.queryByRole('columnheader', {name: 'Owner'})).toBeNull();
        screen.getAllByRole('row')[2].focus();
        await user.keyboard('{Enter}');
        expect(onRowClick).toHaveBeenCalledWith('j2');
    });
});

describe('Table keyboard and resizing', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('opens a clickable row with Space as well as Enter', async () => {
        const user = userEvent.setup();
        const onRowClick = vi.fn();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} onRowClick={({detail}) => onRowClick(detail.item.id)}/>);
        screen.getAllByRole('row')[2].focus();
        await user.keyboard(' ');
        expect(onRowClick).toHaveBeenCalledWith('j2');
    });

    it('resizes a column by dragging or with the arrow keys', async () => {
        const user = userEvent.setup();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} resizableColumns/>);
        const handle = screen.getByRole('separator', {name: 'Resize Owner'});
        const header = screen.getByRole('columnheader', {name: /Owner/});
        handle.focus();
        await user.keyboard('{ArrowRight}');
        // jsdom has no layout: the column starts from the 60px floor
        expect(header).toHaveStyle({width: '76px'});
        await user.keyboard('{ArrowLeft}{ArrowLeft}');
        expect(header).toHaveStyle({width: '60px'});
        fireEvent.pointerDown(handle, {clientX: 100});
        fireEvent.pointerMove(window, {clientX: 140});
        fireEvent.pointerUp(window);
        expect(header).toHaveStyle({width: '100px'});
    });

    it('steps dropOrder columns aside, lowest first, until the rest fit, and brings them back on a wider box', () => {
        // each column is 200px wide: a 500px box holds two of the four
        const box = {width: 500};
        const observers: (() => void)[] = [];
        vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { observers.push(callback); } observe() {} disconnect() {} });
        const restoreProps = (['scrollWidth', 'clientWidth'] as const).map(key => {
            const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
            Object.defineProperty(HTMLElement.prototype, key, {configurable: true, get() {
                if (!this.classList?.contains('ui-table__scroll')) return 0;
                const table = this.querySelectorAll('thead th').length * 200;
                return key === 'clientWidth' ? box.width : Math.max(box.width, table);
            }});
            return () => original ? Object.defineProperty(HTMLElement.prototype, key, original) : delete (HTMLElement.prototype as any)[key];
        });
        const relayout = () => act(() => observers.forEach(callback => callback()));
        try {
            const columns: TableProps.ColumnDefinition<Job>[] = [COLUMNS[0], {...COLUMNS[1], dropOrder: 2}, {id: 'project', header: 'Project', cell: () => 'aero', dropOrder: 1}, COLUMNS[2]];
            render(<Table items={JOBS} columnDefinitions={columns} stickyColumns={{last: 1}}/>);
            relayout(); relayout();
            expect(screen.getAllByRole('columnheader').map(th => th.textContent)).toEqual(['Job', 'Cost']);
            box.width = 650;
            relayout(); relayout();
            // 600px with Owner back: it fits; Project needs 800
            expect(screen.getAllByRole('columnheader').map(th => th.textContent)).toEqual(['Job', 'Owner', 'Cost']);
            box.width = 900;
            relayout(); relayout();
            expect(screen.getAllByRole('columnheader').map(th => th.textContent)).toEqual(['Job', 'Owner', 'Project', 'Cost']);
        } finally {
            restoreProps.forEach(undo => undo());
            vi.unstubAllGlobals();
        }
    });

    it('makes an overflowing table a focusable, named region', () => {
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
        vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
        render(<Table items={JOBS} columnDefinitions={COLUMNS} ariaLabels={{tableLabel: 'Jobs'}}/>);
        expect(screen.getByRole('region', {name: 'Jobs'})).toHaveAttribute('tabindex', '0');
        vi.restoreAllMocks();
    });
});

describe('Pagination', () => {
    it('windows page numbers and reports next and page changes', async () => {
        expect(pageWindow(5, 10)).toEqual([1, null, 4, 5, 6, null, 10]);
        expect(pageWindow(1, 1, true)).toEqual([1, null]);
        const user = userEvent.setup();
        const events: string[] = [];
        render(<Pagination currentPageIndex={2} pagesCount={3} onChange={({detail}) => events.push(`page ${detail.currentPageIndex}`)}
            onNextPageClick={({detail}) => events.push(`next ${detail.requestedPageIndex} ${detail.requestedPageAvailable}`)}/>);
        expect(screen.getByRole('button', {name: 'Page 2'})).toHaveAttribute('aria-current', 'page');
        await user.click(screen.getByRole('button', {name: 'Next page'}));
        expect(events).toEqual(['next 3 true', 'page 3']);
    });
});

describe('Table as cards', () => {
    let restore = () => {};
    beforeEach(async () => {
        const {mockViewport} = await import('../../test-support');
        restore = mockViewport(375);
    });
    afterEach(() => restore());

    it('renders each item as a card: title, subtitle, then labelled fields, with its selection control', async () => {
        const onSelectionChange = vi.fn();
        render(<Table items={JOBS} columnDefinitions={COLUMNS} selectionType="single" onSelectionChange={onSelectionChange}
            cardColumns={['owner', 'id', 'cost', 'missing']} ariaLabels={{tableLabel: 'Jobs'}}/>);
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        const cards = within(screen.getByRole('list', {name: 'Jobs'})).getAllByRole('listitem');
        expect(cards).toHaveLength(3);
        expect(cards[0].querySelector('.ui-table__card-title')).toHaveTextContent('kim');
        expect(cards[0].querySelector('.ui-table__card-subtitle')).toHaveTextContent('j1');
        expect(within(cards[0]).getByText('Cost').nextSibling).toHaveTextContent('$30');
        await userEvent.click(within(cards[1]).getByRole('radio'));
        expect(onSelectionChange.mock.calls[0][0].detail.selectedItems).toEqual([JOBS[1]]);
    });

    it('says when there is nothing to show', () => {
        render(<Table items={[]} columnDefinitions={COLUMNS} cardColumns={['id']} empty="No jobs"/>);
        expect(screen.getByText('No jobs')).toBeInTheDocument();
        expect(screen.queryByRole('list')).not.toBeInTheDocument();
    });
});

describe('Table on a phone and when wide', () => {
    let restore = () => {};
    afterEach(() => restore());

    it('turns every table into cards on a phone, title from the row header, numbers set as numbers', async () => {
        const {mockViewport} = await import('../../test-support');
        restore = mockViewport(375);
        const columns: TableProps.ColumnDefinition<Job>[] = [...COLUMNS, {id: 'note', header: 'Status Detail', cell: () => 'Waiting for a node', cardSpan: 'full'},
            {id: 'secret', header: 'Secret', cell: () => 'x', cardHidden: true}];
        render(<Table items={JOBS} columnDefinitions={columns} ariaLabels={{tableLabel: 'Jobs'}}/>);
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        const card = within(screen.getByRole('list', {name: 'Jobs'})).getAllByRole('listitem')[0];
        expect(card.querySelector('.ui-table__card-title')).toHaveTextContent('j1');
        expect(card.querySelector('.ui-table__card-subtitle')).toBeNull();
        expect(within(card).getByText('Status detail').parentElement).toHaveClass('ui-table__card-field--full');
        expect(within(card).getByText('Cost').parentElement).toHaveClass('ui-table__card-field--number');
        expect(within(card).queryByText('Secret')).toBeNull();
    });

    it('keeps rows above phone width even when the page names card columns', () => {
        render(<Table items={JOBS} columnDefinitions={COLUMNS} cardColumns={['id', 'owner']}/>);
        expect(screen.getByRole('table')).toBeInTheDocument();
    });

    it('leaves out a column that is hidden by default when the page sets no visible columns', () => {
        render(<Table items={JOBS} columnDefinitions={[...COLUMNS, {id: 'extra', header: 'Extra', cell: () => 'x', hiddenByDefault: true}]}/>);
        expect(screen.queryByRole('columnheader', {name: 'Extra'})).toBeNull();
        expect(screen.getByRole('columnheader', {name: 'Cost'})).toBeInTheDocument();
    });

    it('keeps the table when a page opts out of cards', async () => {
        const {mockViewport} = await import('../../test-support');
        restore = mockViewport(375);
        render(<Table items={JOBS} columnDefinitions={COLUMNS} cardColumns={false}/>);
        expect(screen.getByRole('table')).toBeInTheDocument();
    });

    it('pins the first column and shows a scroll hint while columns are cut off at the right', () => {
        const sizes = {scrollWidth: 900, clientWidth: 400, scrollLeft: 0};
        const restoreProps = (['scrollWidth', 'clientWidth', 'scrollLeft'] as const).map(key => {
            const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
            Object.defineProperty(HTMLElement.prototype, key, {configurable: true, get() {return this.classList?.contains('ui-table__scroll') ? sizes[key] : 0;}});
            return () => original ? Object.defineProperty(HTMLElement.prototype, key, original) : delete (HTMLElement.prototype as any)[key];
        });
        try {
            const {container} = render(<Table items={JOBS} columnDefinitions={COLUMNS} stickyColumns={{last: 1}}/>);
            expect(container.querySelector('.ui-table__frame')).toHaveClass('ui-table__frame--more');
            expect(screen.getAllByRole('rowheader')[0]).toHaveClass('ui-table__sticky');
            // the actions column (last) stays at the right edge
            expect(screen.getAllByText('$30')[0]).toHaveClass('ui-table__sticky-end');
            sizes.scrollLeft = 500;
            fireEvent.scroll(container.querySelector('.ui-table__scroll')!);
            expect(container.querySelector('.ui-table__frame')).not.toHaveClass('ui-table__frame--more');
        } finally {
            restoreProps.forEach(undo => undo());
        }
    });
});
