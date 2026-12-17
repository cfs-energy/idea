import {ReportingRow, ReportingRows} from '../../client/reporting-model';
import {tableTotal} from './reporting-table';

const row = (key: string, spend: number, jobs: number, requested: number, elapsed: number, idle: number): ReportingRow => ({key, label: key, spend_total: String(spend),
    spend_by_facet: {jobs: String(spend), desktops: null, desktop_disks: null, shared_storage: null, ai: null}, job_count: jobs, node_hours: null,
    requested_walltime_hours: String(requested), elapsed_hours: String(elapsed), efficiency_pct: String(elapsed / requested * 100), desktop_hours: '5', idle_stops: idle, coverage: {}});
const server: ReportingRow = {...row('total', 999, 150, 10, 6, 1), label: 'Everyone'};
const rows = (listing: ReportingRow[], total_rows: number, cursor?: string): ReportingRows => ({listing, total_rows, paginator: {page_size: 25, cursor}, coverage: {}, warnings: []});

it('takes money from the period total and sums counts and hours when every row is shown', () => {
    const footer = tableTotal(server, rows([row('a', 100, 3, 10, 9, 4), row('b', 50, 2, 10, 7, 6)], 2), 1)!;
    expect(footer.label).toBe('Total');
    // one total for the by-user and by-project tables: the server's, not a sum of rounded rows
    expect(footer.row.spend_total).toBe('999');
    expect(footer.row.spend_by_facet.jobs).toBe('999');
    expect(footer.row.job_count).toBe(5);
    expect(footer.row.idle_stops).toBe(10);
    expect(Number(footer.row.desktop_hours)).toBe(10);
    // weighted, not the server's unrelated figure: 16 of 20 hours
    expect(Number(footer.row.efficiency_pct)).toBe(80);
});
it('shows one disk total in the by-user and by-project tables, whatever the rows round to', () => {
    const facets = (disks: string) => ({jobs: null, desktops: null, desktop_disks: disks, shared_storage: null, ai: null});
    const total = {...server, spend_by_facet: facets('31.05')};
    const byUser = rows([{...row('a', 1, 0, 1, 1, 0), spend_by_facet: facets('15.52')}, {...row('b', 1, 0, 1, 1, 0), spend_by_facet: facets('15.52')}], 2);
    const byProject = rows([{...row('!unallocated', 1, 0, 1, 1, 0), spend_by_facet: facets('31.05')}], 1);
    expect(tableTotal(total, byUser, 1)!.row.spend_by_facet.desktop_disks).toBe('31.05');
    expect(tableTotal(total, byProject, 1)!.row.spend_by_facet.desktop_disks).toBe('31.05');
});
it("labels the server's period total as covering all rows when the table is paged", () => {
    const footer = tableTotal(server, rows([row('a', 100, 3, 10, 9, 4)], 123, '25'), 1)!;
    expect(footer.label).toBe('Total (all 123)');
    expect(footer.row.spend_total).toBe('999');
});

import {columnHours} from './reporting-format';
it('prints table hours with one rule: one decimal under 10, whole hours from 10', () => {
    expect([7.04, 9.96, 23.9, 32.8, 123.4, 0].map(columnHours)).toEqual(['7.0', '10.0', '24', '33', '123', '0']);
});
