import {ansiSegments} from './ansi';

describe('ansiSegments', () => {
    it('turns SGR colour into classes and drops other escapes', () => {
        const state = {style: {}};
        expect(ansiSegments('\x1b[1;31mFAILED\x1b[0m step 3\x1b[2K', state)).toEqual([
            {text: 'FAILED', className: 'ansi-fg-1 ansi-bold'},
            {text: ' step 3'}
        ]);
        expect(ansiSegments('\x1b[92mok\x1b[39m \x1b[44;4mblue\x1b[m', state)).toEqual([
            {text: 'ok', className: 'ansi-fg-2 ansi-bold'},
            {text: ' '},
            {text: 'blue', className: 'ansi-bg-4 ansi-underline'}
        ]);
        expect(ansiSegments('\x1b[38;5;3mwarn \x1b[38;2;1;2;3mrgb', state)).toEqual([{text: 'warn rgb', className: 'ansi-fg-3'}]);
    });

    it('carries a colour into the next line until it is reset', () => {
        const state = {style: {}};
        ansiSegments('\x1b[33mstarts here', state);
        expect(ansiSegments('still yellow\x1b[0m done', state)).toEqual([{text: 'still yellow', className: 'ansi-fg-3'}, {text: ' done'}]);
    });
});
