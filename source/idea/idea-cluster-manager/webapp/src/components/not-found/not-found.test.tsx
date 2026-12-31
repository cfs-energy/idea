import React from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import NotFound from './not-found';

const open = () => render(<MemoryRouter initialEntries={['/no-such-page']}><NotFound/></MemoryRouter>);

describe('NotFound', () => {
    beforeEach(() => { document.title = 'IDEA'; });

    it('is the page h1 with one line and the way home, and names itself in the tab', () => {
        const {unmount} = open();
        expect(screen.getByRole('heading', {level: 1, name: 'Page not found'})).toBeInTheDocument();
        expect(screen.getByText(/link may be out of date/)).toHaveTextContent('Nothing lives at /no-such-page.');
        expect(screen.getByRole('link', {name: 'Go to Home'})).toHaveAttribute('href', '#/home');
        expect(document.title).toMatch(/^Page not found · /);
        unmount();
        expect(document.title).not.toMatch(/^Page not found/);
    });

    it('opens the jump box to search for the page', async () => {
        const keys: KeyboardEvent[] = [];
        const listen = (event: KeyboardEvent) => keys.push(event);
        document.addEventListener('keydown', listen);
        open();
        await userEvent.click(screen.getByRole('button', {name: 'Search pages'}));
        document.removeEventListener('keydown', listen);
        expect(keys.some(event => event.key === 'k' && (event.ctrlKey || event.metaKey))).toBe(true);
    });
});
