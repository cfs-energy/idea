// AA contrast for every text token on every surface it sits on, in both themes, read from tokens.css.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const css = readFileSync(join(__dirname, '..', 'tokens.css'), 'utf8');
const block = (selector: string) => {
    const body = css.slice(css.indexOf(`${selector} {`));
    return Object.fromEntries([...body.slice(0, body.indexOf('}')).matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})/g)].map(m => [m[1], m[2]]));
};
const dark = block(':root, [data-theme="dark"]');
const light = {...dark, ...block('[data-theme="light"]')};
const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
};

const TEXT = ['text', 'text-2', 'text-3', 'accent-text', 'ok', 'warn', 'danger', 'info', 'plasma'];
const SURFACES = ['bg', 'bg-sunken', 'surface', 'surface-2', 'surface-raised', 'selected'];

describe.each([['dark', dark], ['light', light]])('%s theme', (_, tokens) => {
    it.each(TEXT)('%s is at least 4.5:1 on every surface', name => {
        const failing = SURFACES.filter(surface => ratio(tokens[name], tokens[surface]) < 4.5).map(surface => `${surface} ${ratio(tokens[name], tokens[surface]).toFixed(2)}`);
        expect(failing).toEqual([]);
    });
    it('primary button label, control boundaries and chart marks meet their minimums', () => {
        expect(ratio(tokens['on-accent'], tokens.accent)).toBeGreaterThanOrEqual(4.5);
        for (const surface of ['bg', 'surface', 'surface-raised']) expect(ratio(tokens['control-border'], tokens[surface])).toBeGreaterThanOrEqual(3);
        for (const color of ['ansi-0', 'ansi-1', 'ansi-2', 'ansi-3', 'ansi-4', 'ansi-5', 'ansi-6', 'ansi-7']) expect(ratio(tokens[color], tokens['bg-sunken'])).toBeGreaterThanOrEqual(4.5);
        const storage = ['storage-ssd', 'storage-capacity-pool', 'storage-throughput', 'storage-scratch', 'storage-backups', 'storage-transfer', 'storage-other'];
        for (const mark of storage) for (const surface of ['surface', 'surface-2']) expect(ratio(tokens[mark], tokens[surface])).toBeGreaterThanOrEqual(3);
        // one hue: a storage category never borrows a facet or status colour
        const facets = ['series-1', 'series-2', 'series-5', 'series-6', 'series-7', 'ok', 'warn', 'info', 'plasma-mark'].map(name => tokens[name].toUpperCase());
        expect(storage.filter(mark => facets.includes(tokens[mark].toUpperCase()))).toEqual([]);
        // neighbours in the ramp stay apart, so stacked segments read as separate steps
        storage.slice(1).forEach((mark, index) => expect(ratio(tokens[mark], tokens[storage[index]])).toBeGreaterThanOrEqual(1.15));
        for (const mark of ['series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6', 'series-7', 'plasma-mark', 'accent-text']) expect(ratio(tokens[mark], tokens.surface)).toBeGreaterThanOrEqual(3);
    });
});
