import {FitAddon as GhosttyFitAddon, Ghostty, Terminal, UrlRegexProvider} from 'ghostty-web';
import type {GhosttyCell, ITheme} from 'ghostty-web';
import wasmUrl from 'ghostty-web/ghostty-vt.wasm?url';

export class FitAddon extends GhosttyFitAddon {
    override proposeDimensions() {
        const size = super.proposeDimensions();
        return size && {cols: Math.min(500, Math.max(1, size.cols)), rows: Math.min(500, Math.max(1, size.rows))};
    }
}
export const TERMINAL_FONT = '"MesloLGS NF", ui-monospace, Menlo, monospace';

export async function createTerminal() {
    // The canvas measures glyphs once at open, so the webfont must be loaded first; a failed load falls back.
    await document.fonts?.load(`16px ${TERMINAL_FONT}`).catch(() => undefined);
    return new Terminal({
        // One WASM instance per terminal. 0.4.0 hands a disposed terminal's memory to the next one
        // uncleared, so a shared instance shows the previous shell's output, even another user's.
        // ponytail: fetches (HTTP-cached) and compiles the 413 KB module per tab; share one once upstream clears freed pages.
        ghostty: await Ghostty.load(wasmUrl),
        fontSize: 16, fontFamily: TERMINAL_FONT,
        cursorBlink: true, scrollback: 5000,
        // 0.4.0 requires a complete palette when passing a scrollback limit.
        theme: {
            foreground: '#cccccc', background: '#000000', cursor: '#cccccc',
            black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
            blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
            brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543',
            brightBlue: '#3b8eea', brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
        },
    });
}

export function configureTerminal(term: Terminal) {
    const surface = term.element!;
    // 0.4.0 paints its scrollbar inside the canvas, over the last ~14px of text, and wipes that strip with the
    // background each time it shows: the last column was cut in half (FitAddon reserves the room outside the canvas).
    // shortcut: no in-terminal scrollbar (wheel, touch and keys still scroll); restore it once upstream draws it in the reserved gutter.
    const renderer = term.renderer as unknown as {renderScrollbar: () => void} | undefined;
    if (renderer) renderer.renderScrollbar = () => {};
    const urls = new UrlRegexProvider(term);
    // Later providers replace identical ranges from the built-in provider.
    term.registerLinkProvider({provideLinks: (row, callback) => urls.provideLinks(row, links => callback(links?.map(link => ({
        ...link,
        activate: () => {
            if (term.hasSelection()) return;
            try {
                const url = new URL(link.text);
                if (['https:', 'http:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer');
            } catch { /* Ignore malformed terminal output. */ }
        },
    }))))});
    // Phone keyboards may emit beforeinput without a usable keydown. IME stays upstream.
    const beforeInput = (event: InputEvent) => {
        if (event.isComposing) return;
        const data = ({deleteContentBackward: '\x7f', deleteContentForward: '\x1b[3~', insertParagraph: '\r', insertLineBreak: '\r'} as Record<string, string>)[event.inputType]
            ?? (['insertText', 'insertReplacementText'].includes(event.inputType) ? event.data : null);
        if (data) {event.preventDefault(); term.input(data, true);}
    };
    surface.addEventListener('beforeinput', beforeInput);
    // 0.4.0 turns the wheel into arrow keys on the alternate screen even when the app asked for mouse
    // events, so tmux with mouse on, and full-screen apps, got history keys instead of a scroll.
    let pending = 0;
    term.attachCustomWheelEventHandler?.(event => {
        if (!term.hasMouseTracking()) return false;
        event.preventDefault();
        pending += event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 33;
        const steps = Math.trunc(pending / 33);
        if (steps === 0) return true;
        pending -= steps * 33;
        const box = (surface.querySelector('canvas') ?? surface).getBoundingClientRect();
        const cell = term.renderer?.getMetrics();
        term.input(wheelReport(steps, cell ? (event.clientX - box.left) / cell.width : 0, cell ? (event.clientY - box.top) / cell.height : 0, term.cols, term.rows, term.getMode(1006)), true);
        return true;
    });
    return () => {surface.removeEventListener('beforeinput', beforeInput); urls.dispose(); term.attachCustomWheelEventHandler?.(undefined);};
}

/** Mouse wheel reports, as xterm sends them: SGR (mode 1006) or the legacy byte form; at most 5 a wheel event. */
export function wheelReport(steps: number, x: number, y: number, cols: number, rows: number, sgr: boolean) {
    const button = steps < 0 ? 64 : 65;
    const col = Math.min(cols, Math.max(1, Math.floor(x) + 1)), row = Math.min(rows, Math.max(1, Math.floor(y) + 1));
    const one = sgr ? `\x1b[<${button};${col};${row}M` : `\x1b[M${String.fromCharCode(32 + button, Math.min(255, 32 + col), Math.min(255, 32 + row))}`;
    return one.repeat(Math.min(5, Math.abs(steps)));
}

// 0.4.0's options.theme setter does not update the renderer or VT default colors.
// Adapt its public render API without resetting the terminal or replaying shell output.
export function portalTheme(term: Terminal) {
    const renderer = term.renderer!;
    const render = renderer.render.bind(renderer);
    let foreground = [204, 204, 204], background = [0, 0, 0];
    const recolor = (cells: GhosttyCell[] | null) => cells?.map(cell => ({
        ...cell,
        // shortcut: 0.4.0 exposes RGB only; explicit #cccccc/#000000 also follow the theme.
        // Remove this mapping when upstream exposes mutable VT defaults and color flags.
        ...(cell.fg_r === 204 && cell.fg_g === 204 && cell.fg_b === 204 ? {fg_r: foreground[0], fg_g: foreground[1], fg_b: foreground[2]} : {}),
        ...(cell.bg_r === 0 && cell.bg_g === 0 && cell.bg_b === 0 ? {bg_r: background[0], bg_g: background[1], bg_b: background[2]} : {}),
    })) ?? null;
    renderer.render = (buffer, force, viewport, scrollback, opacity) => render({
        getLine: row => recolor(buffer.getLine(row)),
        getCursor: () => buffer.getCursor(), getDimensions: () => buffer.getDimensions(),
        isRowDirty: row => buffer.isRowDirty(row), needsFullRedraw: () => buffer.needsFullRedraw?.() ?? false,
        clearDirty: () => buffer.clearDirty(), getGraphemeString: (row, col) => buffer.getGraphemeString?.(row, col) ?? '',
    }, force, viewport, scrollback && {
        getScrollbackLine: row => recolor(scrollback.getScrollbackLine(row)),
        getScrollbackLength: () => scrollback.getScrollbackLength(),
    }, opacity);
    return (theme: ITheme) => {
        // Computed portal colors are rgb() values, including in both supported modes.
        foreground = theme.foreground!.match(/\d+/g)!.slice(0, 3).map(Number);
        background = theme.background!.match(/\d+/g)!.slice(0, 3).map(Number);
        renderer.setTheme({...theme, selectionBackground: theme.foreground, selectionForeground: theme.background});
        renderer.render(term.wasmTerm!, true, term.getViewportY(), term);
    };
}
