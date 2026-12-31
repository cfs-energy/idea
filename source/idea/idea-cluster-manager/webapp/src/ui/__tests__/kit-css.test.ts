// Regressions in ui.css that only show on screen: checked against the stylesheet itself.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const css = readFileSync(join(__dirname, '..', 'ui.css'), 'utf8');
const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
};

describe('ui.css', () => {
    afterEach(() => document.head.querySelectorAll('style').forEach(style => style.remove()));

    it('keeps a hidden file input hidden: the kit file-picker rule does not beat the hidden attribute', () => {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.append(style);
        document.body.innerHTML = '<input type="file" hidden id="hidden"><input type="file" id="shown">';
        expect(getComputedStyle(document.getElementById('hidden')!).display).toBe('none');
        expect(getComputedStyle(document.getElementById('shown')!).display).toBe('block');
    });

    it('never shrinks a tab below its label in an overflowing strip', () => {
        expect(rule('.ui-tabs__tab')).toMatch(/flex: none/);
    });
});
