import React from 'react';
import {fireEvent, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {Tabs} from '../disclosure';

const TABS = [
    {id: 'jobs', label: 'Jobs', content: 'jobs panel'},
    {id: 'nodes', label: 'Nodes', content: 'nodes panel', disabled: true},
    {id: 'queues', label: 'Queues', content: 'queues panel'},
    {id: 'apps', label: 'Apps', content: 'apps panel'}
];

describe('Tabs', () => {
    it('arrows select the next enabled tab and wrap; Home and End jump', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(<Tabs tabs={TABS} ariaLabel="Scheduler" onChange={({detail}) => onChange(detail.activeTabId)}/>);
        const jobs = screen.getByRole('tab', {name: 'Jobs'});
        expect(jobs).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tabpanel')).toHaveTextContent('jobs panel');
        jobs.focus();
        await user.keyboard('{ArrowRight}');
        expect(screen.getByRole('tab', {name: 'Queues'})).toHaveFocus();
        expect(onChange).toHaveBeenLastCalledWith('queues');
        expect(screen.getByRole('tabpanel', {name: 'Queues'})).toHaveTextContent('queues panel');
        await user.keyboard('{End}');
        expect(screen.getByRole('tab', {name: 'Apps'})).toHaveAttribute('aria-selected', 'true');
        await user.keyboard('{ArrowRight}');
        expect(screen.getByRole('tab', {name: 'Jobs'})).toHaveFocus();
        await user.keyboard('{ArrowLeft}{Home}');
        expect(screen.getByRole('tab', {name: 'Jobs'})).toHaveAttribute('aria-selected', 'true');
    });

    it('keeps one tab in the tab order', () => {
        render(<Tabs tabs={TABS} activeTabId="queues"/>);
        expect(screen.getAllByRole('tab').filter(tab => tab.tabIndex === 0).map(tab => tab.textContent)).toEqual(['Queues']);
    });
});

describe('Tabs that do not fit', () => {
    it('fade at the edge with more tabs behind it', () => {
        const sizes = {scrollWidth: 600, clientWidth: 300, scrollLeft: 0};
        const restore = (['scrollWidth', 'clientWidth', 'scrollLeft'] as const).map(key => {
            const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
            Object.defineProperty(HTMLElement.prototype, key, {configurable: true, get() {return this.classList?.contains('ui-tabs__list') ? sizes[key] : 0;}});
            return () => original ? Object.defineProperty(HTMLElement.prototype, key, original) : delete (HTMLElement.prototype as any)[key];
        });
        try {
            render(<Tabs tabs={[{id: 'a', label: 'General'}, {id: 'b', label: 'Controller'}, {id: 'c', label: 'Services'}]}/>);
            const list = screen.getByRole('tablist');
            expect(list).toHaveClass('ui-tabs__list--more-end');
            expect(list).not.toHaveClass('ui-tabs__list--more-start');
            sizes.scrollLeft = 300;
            fireEvent.scroll(list);
            expect(list).toHaveClass('ui-tabs__list--more-start');
            expect(list).not.toHaveClass('ui-tabs__list--more-end');
        } finally {
            restore.forEach(undo => undo());
        }
    });

    it('scroll the selected tab into sight when the strip opens on a later tab', () => {
        const restore = (['scrollWidth', 'clientWidth', 'offsetLeft', 'offsetWidth'] as const).map(key => {
            const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
            Object.defineProperty(HTMLElement.prototype, key, {configurable: true, get() {
                if (this.classList?.contains('ui-tabs__list')) return ({scrollWidth: 600, clientWidth: 300} as Record<string, number>)[key] ?? 0;
                if (this.getAttribute?.('role') === 'tab') return key === 'offsetWidth' ? 100 : key === 'offsetLeft' ? 100 * Array.from(this.parentElement!.children).indexOf(this) : 0;
                return 0;
            }});
            return () => original ? Object.defineProperty(HTMLElement.prototype, key, original) : delete (HTMLElement.prototype as any)[key];
        });
        const scrollTo = vi.fn();
        (HTMLElement.prototype as any).scrollTo = scrollTo;
        try {
            render(<Tabs activeTabId="f" tabs={['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({id, label: id}))}/>);
            // tab f spans 500-600 in a 300px box: scrolled so its end and the 48px fade fit
            expect(scrollTo).toHaveBeenCalledWith({left: 348});
        } finally {
            restore.forEach(undo => undo());
            delete (HTMLElement.prototype as any).scrollTo;
        }
    });
});
