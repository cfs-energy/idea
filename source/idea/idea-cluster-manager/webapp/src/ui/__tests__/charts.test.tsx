import React from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {BarChart, isPending, LineChart, niceTicks, PieChart} from '../charts';

const day = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
const SERIES = [
    {title: 'Jobs', type: 'bar' as const, data: [1, 2, 3, 4].map(d => ({x: day(d), y: d * 100}))},
    {title: 'Desktops', type: 'bar' as const, data: [1, 2, 3, 4].map(d => ({x: day(d), y: 50}))}
];
const fmt = (x: Date) => `Dec ${x.getUTCDate()}`;

describe('chart math', () => {
    it('makes round ticks and marks days after billed-through as pending', () => {
        expect(niceTicks(0, 1180)).toEqual([0, 500, 1000, 1500]);
        expect(niceTicks(0, 90)).toEqual([0, 25, 50, 75, 100]);
        expect(niceTicks(0, 0)).toEqual([0, 0.25, 0.5, 0.75, 1]);
        expect(isPending(day(3), day(2))).toBe(true);
        expect(isPending(day(2), day(2))).toBe(false);
        expect(isPending(day(9), undefined)).toBe(false);
    });
});

describe('BarChart', () => {
    it('hatches pending days, draws the billed-through marker, and lists values in a hidden table', () => {
        const {container} = render(<BarChart series={SERIES} stackedBars xTickFormatter={fmt} billedThrough={day(2)} ariaLabel="Daily spend" xTitle="Day"/>);
        const pendingBars = [...container.querySelectorAll('rect[opacity="0.35"]')];
        expect(pendingBars).toHaveLength(4);
        expect(container.querySelectorAll('rect[fill^="url(#"]')).toHaveLength(2);
        expect(container.querySelector('.ui-chart__billed')).not.toBeNull();
        expect(screen.getByText('billed through Dec 2')).toBeInTheDocument();
        const table = screen.getByRole('table', {name: 'Daily spend'});
        expect(table).toHaveTextContent('Dec 3 (not billed yet)');
        expect(screen.getByRole('columnheader', {name: 'Desktops'})).toBeInTheDocument();
    });

    it('is one tab stop; arrows move between points and Enter drills down', async () => {
        const user = userEvent.setup();
        const onItemClick = vi.fn();
        render(<BarChart series={SERIES} stackedBars xTickFormatter={fmt} onItemClick={({detail}) => onItemClick(fmt(detail.x))} ariaLabel="Daily spend"/>);
        const points = screen.getAllByRole('button', {name: /^Dec/});
        expect(points.filter(point => point.getAttribute('tabindex') === '0')).toHaveLength(1);
        await user.tab();
        expect(points[0]).toHaveFocus();
        expect(points[0]).toHaveAccessibleName('Dec 1, Jobs 100, Desktops 50, total 150');
        await user.keyboard('{ArrowRight}{ArrowRight}');
        expect(points[2]).toHaveFocus();
        await user.keyboard('{End}{Enter}');
        expect(onItemClick).toHaveBeenCalledWith('Dec 4');
    });

    it('stacks a negative value down from zero and totals the day net of it', () => {
        const series = [SERIES[0], {title: 'Adjustment', type: 'bar' as const, data: [1, 2, 3, 4].map(d => ({x: day(d), y: -40}))}];
        const {container} = render(<BarChart series={series} stackedBars xTickFormatter={fmt} onItemClick={() => undefined} ariaLabel="Daily spend"/>);
        expect(screen.getAllByRole('button', {name: /^Dec/})[0]).toHaveAccessibleName('Dec 1, Jobs 100, Adjustment -40, total 60');
        // the adjustment bar starts at zero, where the jobs bar starts, and goes the other way
        const [jobs, adjustment] = [...container.querySelectorAll('rect[style]')].slice(0, 2).map(rect => ({y: Number(rect.getAttribute('y')), height: Number(rect.getAttribute('height'))}));
        expect(adjustment.height).toBeGreaterThan(0);
        expect(adjustment.y).toBeCloseTo(jobs.y + jobs.height);
    });

    it('draws an overlay as a tick per day, unstacked, in the legend, the point label and the table', () => {
        const {container} = render(<BarChart series={SERIES.slice(0, 1)} stackedBars xTickFormatter={fmt} ariaLabel="Daily job cost" xTitle="Day"
            overlay={{title: 'Billed', data: [{x: day(1), y: 40}, {x: day(2), y: 250}], valueFormatter: y => `$${y}`}}/>);
        // two days ticked, each a halo and a line
        expect(container.querySelectorAll('g > line[stroke-width="2.5"]')).toHaveLength(2);
        expect(screen.getByRole('list', {name: 'Legend'})).toHaveTextContent('Billed');
        expect(screen.getByRole('columnheader', {name: 'Billed'})).toBeInTheDocument();
        expect(container.querySelector('[aria-label^="Dec 1"]')?.getAttribute('aria-label')).toContain('Billed $40');
        expect(container.querySelector('[aria-label^="Dec 3"]')?.getAttribute('aria-label')).not.toContain('Billed');
    });

    it('shows the empty slot with no data and the error slot with a retry', async () => {
        const user = userEvent.setup();
        const onRecoveryClick = vi.fn();
        const {rerender} = render(<LineChart series={[]} empty="No costs this month"/>);
        expect(screen.getByText('No costs this month')).toBeInTheDocument();
        rerender(<LineChart series={SERIES} statusType="error" errorText="Costs did not load" onRecoveryClick={onRecoveryClick}/>);
        await user.click(screen.getByRole('button', {name: 'Retry'}));
        expect(onRecoveryClick).toHaveBeenCalled();
    });
});

describe('PieChart', () => {
    it('labels segments with share, moves with arrows, and lists them in a table', async () => {
        const user = userEvent.setup();
        render(<PieChart variant="donut" innerMetricValue="$300" ariaLabel="Spend by type" data={[{title: 'SSD', value: 200}, {title: 'Backups', value: 100}, {title: 'Empty', value: 0}]}/>);
        const segments = screen.getAllByRole('img', {name: /Share/});
        expect(segments).toHaveLength(2);
        await user.tab();
        expect(segments[0]).toHaveFocus();
        await user.keyboard('{ArrowRight}');
        expect(segments[1]).toHaveFocus();
        expect(screen.getByRole('table', {name: 'Spend by type'})).toHaveTextContent('Backups100');
    });
});

describe('chart markers', () => {
    it('draws a budget line above the data, grows the axis to it and names it in the legend', () => {
        const {container} = render(<LineChart series={[{title: 'Spend', type: 'line', data: [1, 2, 3].map(d => ({x: day(d), y: d * 100}))}]}
            xTickFormatter={fmt} markers={[{value: 1000, title: 'Budget $1,000'}]} ariaLabel="Spend"/>);
        expect(container.querySelector('.ui-chart__marker')).not.toBeNull();
        expect(screen.getByText('Budget $1,000', {selector: 'li *, li'})).toBeInTheDocument();
        expect(screen.getAllByText('1,000').length).toBeGreaterThan(0);
    });
});
