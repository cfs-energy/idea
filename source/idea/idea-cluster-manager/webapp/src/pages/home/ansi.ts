// SGR colour for the log tail, as the xterm view rendered it: 16 foreground and background colours,
// bold, dim, italic, underline and inverse. 256-colour codes 0-15 map to those; other 256-colour and
// true-colour codes keep the default. Other escapes (cursor moves, titles) are dropped.
export interface AnsiStyle {fg?: number; bg?: number; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; inverse?: boolean}
export interface AnsiSegment {text: string; className?: string}

const SEQUENCE = /\x1b\[([0-9;?]*)([ -\/]*[@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function apply(style: AnsiStyle, params: string): AnsiStyle {
    const codes = params === '' ? [0] : params.split(';').map(Number);
    let next = {...style};
    for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code === 0) next = {};
        else if (code === 1) next.bold = true;
        else if (code === 2) next.dim = true;
        else if (code === 3) next.italic = true;
        else if (code === 4) next.underline = true;
        else if (code === 7) next.inverse = true;
        else if (code === 22) next.bold = next.dim = false;
        else if (code === 23) next.italic = false;
        else if (code === 24) next.underline = false;
        else if (code === 27) next.inverse = false;
        else if (code >= 30 && code <= 37) next.fg = code - 30;
        else if (code >= 90 && code <= 97) next.fg = code - 90 + 8;
        else if (code === 39) delete next.fg;
        else if (code >= 40 && code <= 47) next.bg = code - 40;
        else if (code >= 100 && code <= 107) next.bg = code - 100 + 8;
        else if (code === 49) delete next.bg;
        else if (code === 38 || code === 48) {
            // 5;n picks a palette entry (0-15 map to the basic colours); 2;r;g;b has no basic match
            const color = codes[i + 1] === 5 && codes[i + 2] < 16 ? codes[i + 2] : undefined;
            if (color !== undefined) next[code === 38 ? 'fg' : 'bg'] = color;
            i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
        }
    }
    return next;
}

const classOf = (style: AnsiStyle): string | undefined => {
    const fg = style.inverse ? style.bg ?? 'default-bg' : style.fg;
    const bg = style.inverse ? style.fg ?? 'default-fg' : style.bg;
    const names = [
        fg !== undefined && `ansi-fg-${typeof fg === 'number' ? fg % 8 : fg}`,
        bg !== undefined && `ansi-bg-${typeof bg === 'number' ? bg % 8 : bg}`,
        (style.bold || (typeof fg === 'number' && fg >= 8)) && 'ansi-bold',
        style.dim && 'ansi-dim', style.italic && 'ansi-italic', style.underline && 'ansi-underline'
    ].filter(Boolean);
    return names.length ? names.join(' ') : undefined;
};

/** Splits one line into styled runs. `state` carries the style into the next line, as a terminal does. */
export function ansiSegments(line: string, state: {style: AnsiStyle}): AnsiSegment[] {
    const segments: AnsiSegment[] = [];
    let last = 0;
    const push = (text: string) => {
        if (!text) return;
        const className = classOf(state.style);
        const previous = segments[segments.length - 1];
        if (previous && previous.className === className) previous.text += text;
        else segments.push(className ? {text, className} : {text});
    };
    for (const match of line.matchAll(SEQUENCE)) {
        push(line.slice(last, match.index));
        if (match[2] === 'm') state.style = apply(state.style, match[1]);
        last = match.index! + match[0].length;
    }
    push(line.slice(last));
    return segments;
}
