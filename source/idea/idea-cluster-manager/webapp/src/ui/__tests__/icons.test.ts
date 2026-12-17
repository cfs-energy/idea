// Every icon the pages ask for today (Cloudscape iconName values and FontAwesome imports) exists in the kit.
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {FA_ICON_NAMES, ICONS} from '../icons';

const SRC = join(__dirname, '..', '..');
const sources = (dir: string): string[] => readdirSync(dir).flatMap(entry => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'ui' || entry === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(entry) ? [path] : [];
});

describe('icons', () => {
    const text = sources(SRC).map(file => readFileSync(file, 'utf8')).join('\n');
    it('covers every Cloudscape iconName used in src', () => {
        const names = new Set([...text.matchAll(/iconName[=:]\s*\{?\s*["']([a-z0-9-]+)["']/g), ...text.matchAll(/iconName=\{[^}]*\?\s*'([a-z-]+)'\s*:\s*'([a-z-]+)'/g)].flatMap(m => m.slice(1).filter(Boolean)));
        names.add('expand');
        expect([...names].filter(name => !(name in ICONS))).toEqual([]);
        expect(names.size).toBeGreaterThan(10);
    });
    it('maps every FontAwesome icon imported in src', () => {
        const used = new Set([...text.matchAll(/\b(fa[A-Z][A-Za-z0-9]+)\b/g)].map(m => m[1]));
        expect([...used].filter(name => !FA_ICON_NAMES[name])).toEqual([]);
        expect(Object.values(FA_ICON_NAMES).filter(name => !(name in ICONS))).toEqual([]);
    });
});
