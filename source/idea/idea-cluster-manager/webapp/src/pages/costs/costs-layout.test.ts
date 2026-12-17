// The overview grids: panels below the mix flow in one container, two balanced columns from 1024px.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const css = readFileSync(join(__dirname, 'costs.css'), 'utf8');

it('lays the overview panels out in one flow, never in fixed columns that reorder them on phones', () => {
    expect(css).toMatch(/\.costs-flow\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    expect(css).not.toMatch(/costs-col|\.costs-overview[^{]*\{[^}]*grid-template-areas/);
    // no panel is moved visually: the DOM order is the reading order on every width
    expect(css).not.toMatch(/\.costs-area--(?!brief)[a-z]+[^{]*\{[^}]*\border:/);
});
