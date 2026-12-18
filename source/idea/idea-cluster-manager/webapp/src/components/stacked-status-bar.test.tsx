import { render, screen } from '@testing-library/react';
import { StackedStatusBar, statusSummary } from './stacked-status-bar';

const SEGMENTS = [
    { label: 'READY', count: 4, tone: 'ok' as const, href: '#/s?state=READY' },
    { label: 'Starting', count: 0, tone: 'info' as const },
    { label: 'STOPPED', count: 2, tone: 'muted' as const },
    { label: 'error', count: 1, tone: 'danger' as const }
];

describe('StackedStatusBar', () => {
    it('labels each part in sentence case with its count, leaving out empty parts', () => {
        expect(statusSummary(SEGMENTS)).toBe('Ready 4 · Stopped 2 · Error 1');
        const { container } = render(<StackedStatusBar ariaLabel="Session state" segments={SEGMENTS}/>);
        expect(screen.getByRole('img', { name: 'Session state: Ready 4 · Stopped 2 · Error 1' })).toBeInTheDocument();
        expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['Ready 4', 'Stopped 2', 'Error 1']);
        expect(screen.queryByText(/READY|STOPPED|Starting/)).toBeNull();
        expect(screen.getByRole('link', { name: 'Ready 4' })).toHaveAttribute('href', '#/s?state=READY');
        expect([...container.querySelectorAll('.status-bar__segment')].map(segment => segment.className)).toEqual([
            'status-bar__segment ui-tone--ok', 'status-bar__segment ui-tone--muted', 'status-bar__segment ui-tone--danger'
        ]);
    });

    it('says so when every part is empty', () => {
        render(<StackedStatusBar ariaLabel="Session state" segments={[{ label: 'Ready', count: 0, tone: 'ok' }]}/>);
        expect(screen.getByText('No sessions')).toBeInTheDocument();
    });
});
