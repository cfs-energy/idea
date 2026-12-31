import { render, screen, within } from '@testing-library/react';
import { BarList, barListRows, formatPercent } from './bar-list';

const items = (counts: number[]) => counts.map((count, index) => ({ key: `k${index}`, label: `item ${index}`, count }));

describe('barListRows', () => {
    it('sorts descending and keeps everything when there are eight or fewer', () => {
        const rows = barListRows(items([1, 5, 3]));
        expect(rows.map(row => row.count)).toEqual([5, 3, 1]);
        expect(rows.some(row => row.other)).toBe(false);
    });

    it('keeps the top eight and folds the rest, plus what the source left out, into Other', () => {
        const rows = barListRows(items([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 8, 5);
        expect(rows).toHaveLength(9);
        expect(rows.slice(0, 8).map(row => row.count)).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
        expect(rows[8]).toMatchObject({ label: 'Other', count: 1 + 2 + 5, other: true });
    });

    it('gives each row its share of the whole, Other included', () => {
        const rows = barListRows(items([3, 1]), 8, 4);
        expect(rows.map(row => row.percent)).toEqual([37.5, 12.5, 50]);
        expect(rows.reduce((sum, row) => sum + row.percent, 0)).toBe(100);
    });

    it('formats small shares without rounding them to zero', () => {
        expect(formatPercent(0.4)).toBe('<1%');
        expect(formatPercent(0)).toBe('0%');
        expect(formatPercent(66.6)).toBe('67%');
    });
});

describe('BarList', () => {
    it('links each value row and leaves Other unlinked', () => {
        render(<BarList ariaLabel="Instance types" items={items([1, 2, 3, 4, 5, 6, 7, 8, 9])} href={key => `#/x?k=${key}`}/>);
        const list = screen.getByRole('list', { name: 'Instance types' });
        const links = within(list).getAllByRole('link');
        expect(links).toHaveLength(8);
        expect(links[0]).toHaveAttribute('href', '#/x?k=k8');
        expect(links[0]).toHaveAccessibleName('item 8: 9 (20%)');
        expect(within(list).getAllByRole('listitem')).toHaveLength(9);
        expect(within(list).getByText('Other').closest('a')).toBeNull();
    });

    it('says so when there is nothing to count', () => {
        render(<BarList ariaLabel="Project" items={[]}/>);
        expect(screen.getByText('No sessions')).toBeInTheDocument();
    });
});
