// CodeMirror 6 setup, loaded on first use so the editor stays out of the main bundle.
// Languages: the ones pages ask for today (sh, json, text) plus python, yaml and jinja2 from the
// same legacy-modes package; anything else is plain text.
import {Compartment, EditorState, Extension} from '@codemirror/state';
import {EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers} from '@codemirror/view';
import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands';
import {bracketMatching, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting} from '@codemirror/language';
import {highlightSelectionMatches, searchKeymap} from '@codemirror/search';
import {tags} from '@lezer/highlight';
import {PALETTES, paletteTheme} from './code-editor-themes';

async function language(name: string): Promise<Extension> {
    switch (name) {
        case 'sh': case 'bash': case 'shell':
            return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell);
        case 'json':
            return (await import('@codemirror/lang-json')).json();
        case 'python':
            return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/python')).python);
        case 'yaml':
            return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/yaml')).yaml);
        case 'jinja2': case 'jinja':
            return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/jinja2')).jinja2);
        default:
            return [];
    }
}

// The default look takes its colors from tokens.css, so it follows the theme toggle live.
const portalTheme = EditorView.theme({
    '&': {color: 'var(--text)', backgroundColor: 'var(--bg-sunken)', fontSize: '13px', height: '100%'},
    '.cm-scroller': {fontFamily: 'var(--font-mono)', lineHeight: '1.55'},
    '.cm-content': {caretColor: 'var(--accent-text)'},
    '.cm-cursor': {borderLeftColor: 'var(--accent-text)'},
    '&.cm-focused': {outline: 'none'},
    '.cm-gutters': {backgroundColor: 'var(--bg-sunken)', color: 'var(--text-3)', border: 'none', borderRight: '1px solid var(--line)'},
    '.cm-activeLine, .cm-activeLineGutter': {backgroundColor: 'var(--hover)'},
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {backgroundColor: 'var(--selected)'},
    '.cm-selectionMatch': {backgroundColor: 'var(--selected)'},
    '.cm-matchingBracket': {outline: '1px solid var(--line-hover)'},
    '.cm-panels': {backgroundColor: 'var(--surface)', color: 'var(--text)', borderColor: 'var(--line)'},
    '.cm-textfield': {backgroundColor: 'var(--bg)', border: '1px solid var(--line-strong)', borderRadius: '4px', color: 'var(--text)'},
    '.cm-button': {backgroundImage: 'none', backgroundColor: 'var(--surface-raised)', border: '1px solid var(--line-strong)', borderRadius: '4px', color: 'var(--text)'},
    '.cm-searchMatch': {backgroundColor: 'color-mix(in srgb, var(--warn) 30%, transparent)'}
});

const highlight = HighlightStyle.define([
    {tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword], color: 'var(--info)'},
    {tag: [tags.string, tags.special(tags.string)], color: 'var(--ok)'},
    {tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--warn)'},
    {tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--text-3)', fontStyle: 'italic'},
    {tag: [tags.variableName, tags.special(tags.variableName)], color: 'var(--info)'},
    {tag: [tags.propertyName, tags.attributeName], color: 'var(--info)'},
    {tag: [tags.definition(tags.variableName), tags.function(tags.variableName)], color: 'var(--plasma)'},
    {tag: [tags.meta, tags.processingInstruction], color: 'var(--text-2)'}
]);

const lookFor = (name?: string): Extension => name && PALETTES[name] ? paletteTheme(PALETTES[name]) : [portalTheme, syntaxHighlighting(highlight)];

export interface EditorHandle {
    view: EditorView;
    setValue(value: string): void;
    setLanguage(name: string): Promise<void>;
    setWrap(wrap: boolean): void;
    setReadOnly(readOnly: boolean): void;
    setTheme(name?: string): void;
}

export async function createEditor(parent: HTMLElement, options: {
    value: string; language: string; wrap: boolean; readOnly: boolean; theme?: string; ariaLabel?: string;
    onChange(value: string): void; onCursor(line: number, column: number): void;
}): Promise<EditorHandle> {
    const lang = new Compartment(), wrap = new Compartment(), readOnly = new Compartment(), look = new Compartment();
    let applying = false;
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc: options.value,
            extensions: [
                lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), indentOnInput(),
                bracketMatching(), highlightActiveLine(), highlightSelectionMatches(),
                // Tab indents; Escape then Tab leaves the editor (CodeMirror's documented focus escape)
                keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
                look.of(lookFor(options.theme)),
                lang.of(await language(options.language)),
                wrap.of(options.wrap ? EditorView.lineWrapping : []),
                readOnly.of(EditorState.readOnly.of(options.readOnly)),
                EditorView.contentAttributes.of(options.ariaLabel ? {'aria-label': options.ariaLabel} : {}),
                EditorView.updateListener.of(update => {
                    if (update.docChanged && !applying) options.onChange(update.state.doc.toString());
                    if (update.selectionSet || update.docChanged) {
                        const head = update.state.selection.main.head;
                        const line = update.state.doc.lineAt(head);
                        options.onCursor(line.number, head - line.from + 1);
                    }
                })
            ]
        })
    });
    return {
        view,
        setValue(value) {
            if (value === view.state.doc.toString()) return;
            applying = true;
            view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: value}});
            applying = false;
        },
        async setLanguage(name) {
            view.dispatch({effects: lang.reconfigure(await language(name))});
        },
        setWrap(value) {
            view.dispatch({effects: wrap.reconfigure(value ? EditorView.lineWrapping : [])});
        },
        setReadOnly(value) {
            view.dispatch({effects: readOnly.reconfigure(EditorState.readOnly.of(value))});
        },
        setTheme(name) {
            view.dispatch({effects: look.reconfigure(lookFor(name))});
        }
    };
}
