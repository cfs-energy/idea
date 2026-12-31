import {sentenceCase} from '../text';

describe('sentenceCase', () => {
    it('lowers plain capitalized words after the first, keeping acronyms, names and IDs', () => {
        expect(sentenceCase('Created On')).toBe('Created on');
        expect(sentenceCase('IDEA Session Id')).toBe('IDEA session ID');
        expect(sentenceCase('Base OS')).toBe('Base OS');
        expect(sentenceCase('Red Hat Linux Version')).toBe('Red Hat Linux version');
        expect(sentenceCase('All Operating Systems')).toBe('All operating systems');
        expect(sentenceCase('Memory (GiB)')).toBe('Memory (GiB)');
        expect(sentenceCase('Endpoint 1 Protocol')).toBe('Endpoint 1 protocol');
    });
    it('keeps a month abbreviation capitalized: a card label "Cost, Dec" names the month', () => {
        expect(sentenceCase('Cost, Dec')).toBe('Cost, Dec');
        expect(sentenceCase('Spend In Nov')).toBe('Spend in Nov');
    });
});
