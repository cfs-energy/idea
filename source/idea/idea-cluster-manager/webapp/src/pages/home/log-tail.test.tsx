import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { initTestAppContext } from '../../test-support';
import LogTail, { describeTailFailure, IdeaLogTail, MAX_SHOWN_LINES, updatedAgo } from './log-tail';

/** The lines on screen, as the reader sees them. */
const shown = () => screen.getByRole('log').textContent!.split('\n');

function renderTail(tailFile: (...args: any[]) => Promise<any>) {
    const context = initTestAppContext();
    const spy = vi.spyOn(context.client().fileBrowser(), 'tailFile').mockImplementation(tailFile as any);
    render(
        <MemoryRouter initialEntries={['/?file=/home/testuser/run.log&cwd=/home/testuser']}>
            <LogTail {...({} as any)} />
        </MemoryRouter>
    );
    return spy;
}

const POLL = 10000;

/** One poll at a time: React applies state between polls, and the next poll depends on it. */
async function polls(count: number) {
    for (let i = 0; i < count; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(POLL); });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
}

describe('watching the end of a file', () => {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('says it has paused after a quiet stretch, instead of only unticking the box', async () => {
        renderTail(() => Promise.resolve({ lines: [], next_token: 'token' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await polls(11);

        expect(screen.getByText(/Paused: no new lines for 2 minutes/)).toBeInTheDocument();
        expect(screen.getByRole('checkbox')).not.toBeChecked();
    });

    it('runs one poll even when asked to start twice', () => {
        const started = vi.spyOn(globalThis, 'setInterval');
        const already = { interval: 1 };
        IdeaLogTail.prototype.startPolling.call(already as any);
        expect(started).not.toHaveBeenCalled();
    });

    it('stops saying it keeps trying once repeated failures end the polling', async () => {
        let reads = 0;
        renderTail(() => reads++ === 0
            ? Promise.resolve({ lines: [], next_token: 'token' })
            : Promise.reject({ errorCode: 'GENERAL_ERROR', message: 'no' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await polls(13);
        expect(screen.getByRole('checkbox')).not.toBeChecked();
        expect(screen.getByText(/Tick Auto-refresh to try again/)).toBeInTheDocument();
    });

    it('shows the log again when a file that was missing comes back', async () => {
        let reads = 0;
        renderTail(() => {
            reads += 1;
            return reads === 2 ? Promise.reject({ errorCode: 'FILE_NOT_FOUND' }) : Promise.resolve({ lines: [`line ${reads}`], next_token: 'token' });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await polls(1);
        expect(screen.getByText(/This file is gone or was moved/)).toBeInTheDocument();
        await polls(1);
        expect(screen.queryByText(/This file is gone or was moved/)).toBeNull();
        expect(shown()).toContain('line 3');
    });

    it('keeps polling when a line arrives before the limit', async () => {
        let call = 0;
        renderTail(() => {
            call += 1;
            return Promise.resolve({ lines: call === 6 ? ['more'] : [], next_token: 'token' });
        });
        await polls(11);

        expect(screen.queryByText(/Paused/)).toBeNull();
        expect(screen.getByRole('checkbox')).toBeChecked();
    });

    it('does not claim to be refreshing when the first read failed, and ticking the box tries again', async () => {
        const spy = renderTail(() => Promise.reject({ errorCode: 'FILE_NOT_FOUND', message: 'File not found: /x' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        expect(screen.getByText('This file is gone or was moved.')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Back to Files'})).toBeInTheDocument();
        expect(screen.queryByText(/File not found: \/x/)).toBeNull();
        expect(screen.getByRole('checkbox')).not.toBeChecked();

        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        spy.mockImplementation((() => Promise.resolve({ lines: ['back'], next_token: 'token' })) as any);
        await user.click(screen.getByRole('checkbox'));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        expect(shown()).toContain('back');
        expect(screen.getByRole('checkbox')).toBeChecked();
    });

    it('says how many lines are shown and how long ago they were read, and closes with a quiet button', async () => {
        renderTail(() => Promise.resolve({ lines: ['one', 'two'], next_token: 'token' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(screen.getByText('Last 2 lines \u00b7 updated just now')).toBeInTheDocument();

        await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
        expect(screen.getByText('Last 2 lines \u00b7 updated 6 s ago')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Back to Files' })).not.toHaveClass('ui-btn--primary');
        // the file name is the heading, so a narrow screen never breaks it in two; its folder sits under it
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^run\.log$/);
        expect(screen.getByText('/home/testuser')).toBeInTheDocument();
    });

    it('keeps the indentation of a line', async () => {
        renderTail(() => Promise.resolve({ lines: ['  at frame.py line 3\n'], next_token: 'token' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        expect(shown()).toEqual(['  at frame.py line 3']);
    });

    it('says when the file is empty, until a line arrives', async () => {
        let call = 0;
        renderTail(() => {
            call += 1;
            return Promise.resolve({ lines: call === 1 ? [] : ['first'], next_token: 'token' });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(screen.getByText(/This file is empty/)).toBeInTheDocument();

        await polls(1);
        expect(screen.queryByText(/This file is empty/)).toBeNull();
    });

    it('shows text without colour escapes, keeps the last lines, and marks a place on Enter', async () => {
        const many = Array.from({ length: MAX_SHOWN_LINES + 5 }, (_, i) => `line ${i}`);
        renderTail(() => Promise.resolve({ lines: ['\x1b[31merror\x1b[0m: disk full', ...many], next_token: 'token' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const lines = shown();
        expect(lines).toHaveLength(MAX_SHOWN_LINES);
        expect(lines[0]).toBe('line 5');
        expect(screen.getByRole('log').textContent).not.toContain('\x1b');

        fireEvent.keyDown(screen.getByRole('log'), { key: 'Enter' });
        expect(shown().at(-1)).toBe('');
    });

    it('draws colour escapes as colour, not as text', async () => {
        renderTail(() => Promise.resolve({ lines: ['\x1b[1;31mFAILED\x1b[0m step 3'], next_token: 'token' }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(shown()).toEqual(['FAILED step 3']);
        expect(screen.getByText('FAILED')).toHaveClass('ansi-fg-1', 'ansi-bold');
    });

    it('explains each failure in plain words', () => {
        expect(describeTailFailure({ errorCode: 'TAIL_THROTTLE', message: 'tail file request throttled' }).text).toMatch(/Too many live views/);
        expect(describeTailFailure({ errorCode: 'TAIL_THROTTLE' }).type).toBe('warning');
        expect(describeTailFailure({ errorCode: 'NOT_A_TEXT_FILE', message: 'file is not a text file' }).text).toMatch(/isn't a text file/);
        expect(describeTailFailure({ errorCode: 'NOT_A_TEXT_FILE', message: 'file is too large (11 GB)' }).text).toMatch(/too large to watch/);
    });
});

describe('updatedAgo', () => {
    it('reads in seconds, then minutes, then hours', () => {
        expect(updatedAgo(0, 59_000)).toBe('59 s ago');
        expect(updatedAgo(0, 61_000)).toBe('1 min ago');
        expect(updatedAgo(0, 2 * 3600_000 + 5)).toBe('2 h ago');
        expect(updatedAgo(10, 0)).toBe('just now');
        expect(updatedAgo(0, 5_000)).toBe('5 s ago');
    });
});
