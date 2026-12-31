import {act, fireEvent, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import IdeaNavbar, {tickerUnit} from './navbar';
import {initTestAppContext, mockViewport} from '../../test-support';
import {GetCostTickerResult, GetMyCostsResult} from '../../client/data-model';
import {personalCostsCache} from '../../client/personal-costs-cache';
import {shellStore} from '../../pages/home/terminal/shell-store';

// the pill names the month for month to date, as of whenever the test runs
const MONTH = tickerUnit('MTD');

const ready: GetCostTickerResult = {enabled: true, period: 'MTD', total: 12.5, currency: 'USD', as_of: '2026-09-21T12:00:00Z'};

function setup(ticker: GetCostTickerResult = ready) {
    const context = initTestAppContext();
    const read = vi.spyOn(context.client().myCosts(), 'getCostTicker').mockResolvedValue(ticker);
    let update!: (costs: GetMyCostsResult) => void;
    let fail!: () => void;
    const unsubscribe = vi.fn();
    const subscribe = vi.spyOn(personalCostsCache(), 'subscribe').mockImplementation((listener, onError) => {update = listener; fail = () => onError?.(new Error('down')); return unsubscribe;});
    return {read, subscribe, unsubscribe, update: (costs: GetMyCostsResult) => update(costs), fail: () => fail(), ...render(<IdeaNavbar/>)};
}

describe('cost ticker', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('links the portal identity to the landing route', async () => {
        const {container} = setup();
        await act(async () => {});
        expect(container.querySelector('a[href="#/"] img')).toBeInTheDocument();
    });

    it.each(['MTD', 'WTD', 'QTD', 'YTD'] as const)('shows the amount and %s period without prefixes', async period => {
        setup({...ready, period});
        await act(async () => {});
        const link = screen.getByRole('link', {name: /cost so far, updated/});
        expect(link).toHaveTextContent(`You · ${{MTD: MONTH, WTD: 'this week', QTD: 'this quarter', YTD: 'this year'}[period]} $12.50`);
        expect(link).toHaveAttribute('href', '#/costs');
        expect(link).toHaveAccessibleName(expect.stringContaining(`cost so far, updated ${new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(new Date(ready.as_of!))}`));
        expect(screen.queryByText(/Known costs|Estimated costs/)).not.toBeInTheDocument();
    });

    it.each([true, undefined])('names the missing days on the cost link for incomplete=%s', async incomplete => {
        setup({...ready, incomplete});
        await act(async () => {});
        const link = screen.getByRole('link', {name: /Open Costs/});
        expect(link).toHaveAccessibleName(expect.stringContaining('Some days are not fully counted yet'));
        // the amount stays the headline: a plus marks a floor, and only when the costs say so
        expect(link).toHaveTextContent(`You · ${MONTH} $12.50`);
        expect(screen.queryByRole('button', {name: 'Cost information'})).not.toBeInTheDocument();
    });

    it('shows a dash, not the last total, when the costs behind it cannot be read', async () => {
        const {fail} = setup();
        await act(async () => {});
        expect(screen.getByRole('link', {name: /cost so far/})).toHaveTextContent(`You · ${MONTH} $12.50`);
        act(() => fail());
        const link = screen.getByRole('link', {name: /could not be refreshed/});
        expect(link).toHaveTextContent(`You · ${MONTH} \u2013`);
        expect(link).toHaveAttribute('title', "Couldn't refresh costs");
    });

    it('omits the estimate note for complete costs', async () => {
        setup({...ready, incomplete: false});
        await act(async () => {});
        const link = screen.getByRole('link', {name: /Open Costs/});
        expect(link).not.toHaveAccessibleName(expect.stringContaining('not counted'));
        expect(link).toHaveTextContent(`You · ${MONTH} $12.50`);
    });

    it('places the cost link between notifications and the user menu', async () => {
        setup({...ready, incomplete: false});
        await act(async () => {});
        const link = screen.getByRole('link', {name: /Open Costs/});
        const bell = screen.getByRole('button', {name: 'Notifications'});
        const buttons = screen.getAllByRole('button');
        const userMenu = buttons[buttons.length - 1];
        expect(bell.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(link.compareDocumentPosition(userMenu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it.each([['USD', 0], ['EUR', 48.87], ['JPY', 1200], ['GBP', 9.25]] as const)('preserves %s currency and amount %s', async (currency, total) => {
        setup({...ready, currency, total});
        await act(async () => {});
        expect(screen.getByRole('link', {name: /Open Costs/})).toHaveTextContent(`You · ${MONTH} ${new Intl.NumberFormat(undefined, {style: 'currency', currency}).format(total)}`);
    });

    it('reserves no cost control when disabled', async () => {
        setup({enabled: false});
        await act(async () => {});
        expect(screen.queryByRole('link', {name: /cost so far/})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Cost information'})).not.toBeInTheDocument();
    });

    it('retries a loading ticker and clears retries on unmount', async () => {
        const {read, unmount} = setup({...ready, total: undefined});
        await act(async () => {});
        expect(screen.queryByRole('link', {name: /cost so far/})).not.toBeInTheDocument();
        await act(async () => { vi.advanceTimersByTime(15000); });
        expect(read).toHaveBeenCalledTimes(2);
        unmount();
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('polls only when visible and removes the visibility listener on unmount', async () => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        const {read, unmount} = setup({enabled: false});
        await act(async () => {});
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(read).toHaveBeenCalledTimes(2);
        visibility.mockReturnValue('hidden');
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(read).toHaveBeenCalledTimes(2);
        visibility.mockReturnValue('visible');
        await act(async () => { fireEvent(document, new Event('visibilitychange')); });
        expect(read).toHaveBeenCalledTimes(3);
        unmount();
        await act(async () => { fireEvent(document, new Event('visibilitychange')); vi.advanceTimersByTime(300000); });
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('updates MTD totals, currency, timestamp and completeness from the subscription', async () => {
        const {update, unsubscribe, unmount, subscribe} = setup();
        await act(async () => {});
        expect(subscribe).toHaveBeenCalledOnce();
        await act(async () => { update({current: {total: 0, incomplete: false}, currency: 'EUR', refreshed_at: '2026-09-22T12:00:00Z'} as GetMyCostsResult); });
        const link = screen.getByRole('link', {name: /Open Costs/});
        expect(link).toHaveTextContent(`You · ${MONTH} ${new Intl.NumberFormat(undefined, {style: 'currency', currency: 'EUR'}).format(0)}`);
        expect(link).toHaveAccessibleName(expect.stringContaining(`cost so far, updated ${new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(new Date('2026-09-22T12:00:00Z'))}`));
        expect(link).not.toHaveAccessibleName(expect.stringContaining('not counted'));
        await act(async () => { update({current: {total: 48.87, incomplete: true}, currency: 'USD'} as GetMyCostsResult); });
        expect(screen.getByRole('link', {name: /Open Costs/})).toHaveTextContent(`You · ${MONTH} $48.87`);
        expect(screen.getByRole('link', {name: /Open Costs/})).toHaveAccessibleName(expect.stringContaining('Some days are not fully counted yet'));
        unmount();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('unsubscribes when the configured period changes and resubscribes for MTD', async () => {
        const {read, subscribe, unsubscribe, update} = setup();
        await act(async () => {});
        read.mockResolvedValue({...ready, period: 'QTD', total: 99, incomplete: false});
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(unsubscribe).toHaveBeenCalledOnce();
        await act(async () => { update({current: {total: 1, incomplete: true}, currency: 'USD'} as GetMyCostsResult); });
        expect(screen.getByRole('link', {name: /Open Costs/})).toHaveTextContent('You · this quarter $99.00');
        read.mockResolvedValue(ready);
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(subscribe).toHaveBeenCalledTimes(2);
    });

    it('does not subscribe or schedule retries for a response after unmount', async () => {
        const {read, subscribe, unmount} = setup({enabled: false});
        await act(async () => {});
        let resolve!: (ticker: GetCostTickerResult) => void;
        read.mockReturnValue(new Promise(done => {resolve = done;}));
        await act(async () => { vi.advanceTimersByTime(300000); });
        unmount();
        await act(async () => { resolve({...ready, total: undefined}); });
        await act(async () => { vi.advanceTimersByTime(300000); });
        expect(read).toHaveBeenCalledTimes(2);
        expect(subscribe).not.toHaveBeenCalled();
    });
});

describe('shell button', () => {
    const shell = async (targets: {id: string; label: string}[], access = true, enabled = true) => {
        shellStore.reset();
        const context = initTestAppContext();
        if (!enabled) (window as any).idea.app.web_terminal_enabled = false;
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(access);
        vi.spyOn(context.client().myCosts(), 'getCostTicker').mockResolvedValue({enabled: false} as any);
        vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets});
        render(<IdeaNavbar/>);
        await act(async () => {});
    };
    afterEach(() => {vi.restoreAllMocks(); delete (window as any).idea?.app?.web_terminal_enabled; shellStore.reset();});

    it('says when terminal access could not be checked, and clicking tries again', async () => {
        shellStore.reset();
        const context = initTestAppContext();
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.client().myCosts(), 'getCostTicker').mockResolvedValue({enabled: false} as any);
        const listTargets = vi.spyOn(context.client().terminal(), 'listTargets').mockRejectedValueOnce(new Error('down'));
        render(<IdeaNavbar/>);
        await act(async () => {});

        const unavailable = screen.getByRole('button', {name: /Terminal access could not be checked/});
        expect(unavailable).toHaveTextContent('Shell unavailable');

        listTargets.mockResolvedValue({targets: [{id: 'bastion', label: 'Bastion'}]});
        fireEvent.click(unavailable);
        await act(async () => {});
        expect(screen.getByRole('button', {name: 'Open a shell on the login node'})).toBeInTheDocument();
    });

    it('opens a bastion terminal from the top bar when the bastion is a target', async () => {
        await shell([{id: 'bastion', label: 'Bastion'}]);
        const button = screen.getByRole('button', {name: 'Open a shell on the login node'});
        expect(button).toHaveTextContent('Shell');
        fireEvent.click(button);
        expect(shellStore.get().tabs).toEqual([{target: 'bastion', label: 'Shell'}]);
    });

    it.each([
        ['without a bastion', [{id: 'desktop:one', label: 'Work'}], true, true],
        ['without cluster access', [{id: 'bastion', label: 'Bastion'}], false, true],
        ['when Terminal is disabled', [{id: 'bastion', label: 'Bastion'}], true, false],
    ])('is hidden %s', async (_name, targets, access, enabled) => {
        await shell(targets, access, enabled);
        expect(screen.queryByRole('button', {name: 'Open a shell on the login node'})).not.toBeInTheDocument();
    });
});

describe('on a phone', () => {
    let restore: () => void;
    beforeEach(() => { restore = mockViewport(375); shellStore.reset(); });
    afterEach(() => { restore(); vi.restoreAllMocks(); shellStore.reset(); });

    it('keeps one row: no bell, shell or search box, and the shell and notices sit in the account menu', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.auth(), 'getPasswordExpiresInDays').mockReturnValue(3);
        vi.spyOn(context.client().myCosts(), 'getCostTicker').mockResolvedValue(ready);
        vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: [{id: 'bastion', label: 'Bastion'}]});
        render(<IdeaNavbar/>);
        await act(async () => {});

        expect(screen.queryByRole('button', {name: 'Notifications'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Open a shell on the login node'})).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Jump to a page, desktop or job'})).toBeInTheDocument();
        expect(screen.getByRole('link', {name: /Open Costs/})).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', {name: /^Account:/}));
        expect(screen.getByRole('menuitem', {name: /Password expires in 3 days/})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('menuitem', {name: /^Shell/}));
        expect(shellStore.get().tabs).toEqual([{target: 'bastion', label: 'Shell'}]);
    });

    it('leads the account menu with the shell, keeps Help in it, and ends with Sign out', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.client().myCosts(), 'getCostTicker').mockResolvedValue(ready);
        vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: [{id: 'bastion', label: 'Bastion'}]});
        render(<IdeaNavbar helpHref="https://docs.example/home"/>);
        await act(async () => {});
        await userEvent.click(screen.getByRole('button', {name: /^Account:/}));
        const names = screen.getAllByRole('menuitem').map(item => item.textContent);
        expect(names[0]).toMatch(/^Shell/);
        expect(names.at(-1)).toBe('Sign out');
        expect(screen.getByRole('menuitem', {name: 'Help'})).toHaveAttribute('href', 'https://docs.example/home');
    });
});
