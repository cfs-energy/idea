import {expect, it} from 'vitest';
import {applyTheme} from './theme';

it('puts the theme and density on the document element', () => {
    applyTheme(true, true);
    expect(document.documentElement.dataset).toMatchObject({theme: 'dark', density: 'compact'});
    applyTheme(false, false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.hasAttribute('data-density')).toBe(false);
});
