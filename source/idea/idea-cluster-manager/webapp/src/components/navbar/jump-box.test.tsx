import {act, fireEvent, render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {JumpBox, JumpTarget, matchTargets, pageTargets, resetJumpCache} from './jump-box';
import {initTestAppContext, mockViewport} from '../../test-support';
import * as taskNavigation from '../../navigation/task-navigation';
import {AppContext} from '../../common';

const targets: JumpTarget[] = [
    {group: 'Pages', label: 'Jobs: Active', path: '/home/active-jobs'},
    {group: 'Pages', label: 'My account', path: '/home/account-settings'},
    {group: 'Desktops', label: 'beamline', detail: 'ready · g5.xlarge', path: '/home/virtual-desktops'},
    {group: 'Jobs', label: 'plasma run', detail: '2345 · normal · running', path: '/home/active-jobs'},
];

describe('jump box matching', () => {
    it('offers pages before anything is typed', () => {
        expect(matchTargets(targets, '  ').map(target => target.label)).toEqual(['Jobs: Active', 'My account']);
    });

    it('wants every word, in the name, the detail or the kind', () => {
        expect(matchTargets(targets, 'BEAM g5').map(target => target.label)).toEqual(['beamline']);
        expect(matchTargets(targets, '2345')[0].label).toBe('plasma run');
        expect(matchTargets(targets, 'jobs').map(target => target.label)).toEqual(['Jobs: Active', 'plasma run']);
        expect(matchTargets(targets, 'beam nothing')).toEqual([]);
    });

    it('stops at twelve', () => {
        const many = Array.from({length: 40}, (_, index) => ({group: 'Jobs' as const, label: `run ${index}`, path: '/home/active-jobs'}));
        expect(matchTargets(many, 'run')).toHaveLength(12);
    });
});

describe('jump box', () => {
    let routeTo: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        resetJumpCache();
        const context = initTestAppContext();
        routeTo = vi.spyOn(context, 'routeTo').mockImplementation(() => {}) as any;
        vi.spyOn(taskNavigation, 'hasAccess').mockReturnValue(true);
        vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockResolvedValue({listing: [{name: 'beamline', state: 'READY', server: {instance_type: 'g5.xlarge'}}]} as any);
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockRejectedValue({errorCode: 'NETWORK_ERROR'});
    });
    afterEach(() => vi.restoreAllMocks());

    it('lists only pages the person can open, and always their account', () => {
        vi.mocked(taskNavigation.hasAccess).mockReturnValue(false);
        expect(pageTargets(initTestAppContext()).map(target => target.label)).toEqual(['My account']);
    });

    it('takes focus on Ctrl+K, finds a page and opens it from the keyboard', async () => {
        render(<JumpBox/>);
        const box = screen.getByRole('combobox', {name: /Jump to/});
        fireEvent.keyDown(document, {key: 'k', ctrlKey: true});
        expect(box).toHaveFocus();
        await userEvent.type(box, 'my acc');
        expect(box).toHaveAttribute('aria-expanded', 'true');
        const options = within(screen.getByRole('listbox')).getAllByRole('option');
        expect(options).toHaveLength(1);
        expect(options[0]).toHaveTextContent('My account');
        expect(box).toHaveAttribute('aria-activedescendant', options[0].id);
        await userEvent.keyboard('{Enter}');
        expect(routeTo).toHaveBeenCalledWith('/home/account-settings');
        expect(box).toHaveValue('');
        expect(box).toHaveAttribute('aria-expanded', 'false');
    });

    it('finds a desktop by name, and still works when the job list cannot be read', async () => {
        render(<JumpBox/>);
        const box = screen.getByRole('combobox', {name: /Jump to/});
        await userEvent.type(box, 'beam');
        const option = await screen.findByRole('option', {name: /beamline/});
        expect(option).toHaveTextContent('Running · g5.xlarge');
        await userEvent.click(option);
        expect(routeTo).toHaveBeenCalledWith('/home/virtual-desktops');
    });

    it('closes on Escape, then clears what was typed', async () => {
        render(<JumpBox/>);
        const box = screen.getByRole('combobox', {name: /Jump to/});
        await userEvent.type(box, 'acc');
        await act(async () => {});
        await userEvent.keyboard('{Escape}');
        expect(box).toHaveAttribute('aria-expanded', 'false');
        expect(box).toHaveValue('acc');
        await userEvent.keyboard('{Escape}');
        expect(box).toHaveValue('');
    });

    it('says how many more matches there are past the first twelve', async () => {
        vi.spyOn(AppContext.get().client().scheduler(), 'listActiveJobs').mockResolvedValue({listing: Array.from({length: 15}, (_, index) => ({job_id: String(index), name: `sweep ${index}`, state: 'running'}))} as any);
        render(<JumpBox/>);
        await userEvent.type(screen.getByRole('combobox', {name: /Jump to/}), 'sweep');
        expect(await screen.findByText('3 more matches. Type more to narrow the list.')).toBeInTheDocument();
        expect(screen.getAllByRole('option')).toHaveLength(12);
    });

    describe('on a phone', () => {
        let restore: () => void;
        beforeEach(() => { restore = mockViewport(375); });
        afterEach(() => restore());

        it('is a search button that opens the box as a sheet, and Escape puts the button back', async () => {
            render(<JumpBox/>);
            expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
            await userEvent.click(screen.getByRole('button', {name: 'Jump to a page, desktop or job'}));
            const box = screen.getByRole('combobox', {name: /Jump to/});
            expect(box).toHaveFocus();
            expect(box.closest('.idea-jump--sheet')).not.toBeNull();
            expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
            await userEvent.keyboard('{Escape}');
            expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Jump to a page, desktop or job'})).toBeInTheDocument();
        });

        it('closes the sheet when a result is chosen', async () => {
            render(<JumpBox/>);
            await userEvent.click(screen.getByRole('button', {name: 'Jump to a page, desktop or job'}));
            await userEvent.type(screen.getByRole('combobox', {name: /Jump to/}), 'my acc');
            await userEvent.keyboard('{Enter}');
            expect(routeTo).toHaveBeenCalledWith('/home/account-settings');
            expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        });
    });
});
