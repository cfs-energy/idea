import React from 'react';
import {render, screen, within} from '@testing-library/react';
import Gallery from '../gallery';

// jsdom has no layout for Range; CodeMirror measures text with it after mount.
const emptyRects = () => Object.assign([], {item: () => null}) as unknown as DOMRectList;
Range.prototype.getClientRects ??= emptyRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

describe('gallery', () => {
    it('renders every section in both themes without React warnings', async () => {
        const errors = vi.spyOn(console, 'error');
        render(<Gallery/>);
        const dark = screen.getByRole('region', {name: 'Dark theme'});
        const light = screen.getByRole('region', {name: 'Light theme'});
        expect(dark).toHaveAttribute('data-theme', 'dark');
        expect(light).toHaveAttribute('data-theme', 'light');
        for (const theme of [dark, light]) {
            expect(within(theme).getByRole('table', {name: 'Desktops'})).toBeInTheDocument();
            expect(within(theme).getByRole('tablist', {name: 'Desktop'})).toBeInTheDocument();
            expect(within(theme).getByRole('table', {name: 'Daily spend by service'})).toBeInTheDocument();
        }
        expect(await screen.findAllByRole('textbox', {name: 'Job parameters'})).toHaveLength(2);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
    });
});
