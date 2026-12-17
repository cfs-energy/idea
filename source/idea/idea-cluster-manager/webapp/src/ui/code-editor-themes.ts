// The editor themes the Cloudscape (Ace) editor offered, as CodeMirror palettes. These are the one
// place outside tokens.css with fixed colors: each one reproduces a named third-party editor theme a
// person chose on purpose. The default ("Portal") is built from the tokens in code-editor-cm.ts.
import {EditorView} from '@codemirror/view';
import {HighlightStyle, syntaxHighlighting} from '@codemirror/language';
import {Extension} from '@codemirror/state';
import {tags} from '@lezer/highlight';

interface Palette {
    dark: boolean;
    bg: string; fg: string; gutter: string; gutterFg: string; selection: string; cursor: string; activeLine: string;
    keyword: string; string: string; number: string; comment: string; variable: string; property: string; definition: string;
}

const p = (dark: boolean, bg: string, fg: string, gutter: string, gutterFg: string, selection: string, cursor: string, activeLine: string,
    keyword: string, string: string, number: string, comment: string, variable: string, property: string, definition: string): Palette =>
    ({dark, bg, fg, gutter, gutterFg, selection, cursor, activeLine, keyword, string, number, comment, variable, property, definition});

export const PALETTES: Record<string, Palette> = {
    github_light_default: p(false, '#ffffff', '#1f2328', '#ffffff', '#6e7781', '#b6e3ff', '#0969da', '#eaeef280', '#cf222e', '#0a3069', '#0550ae', '#6e7781', '#953800', '#0550ae', '#8250df'),
    chrome: p(false, '#ffffff', '#000000', '#ebebeb', '#333333', '#b5d5ff', '#000000', '#0000000f', '#0000ff', '#1a1aa6', '#0000cd', '#236e24', '#318495', '#0000a2', '#0000a2'),
    xcode: p(false, '#ffffff', '#000000', '#e8e8e8', '#333333', '#b5d5ff', '#000000', '#00000012', '#c800a4', '#df0002', '#3a00dc', '#008e00', '#000000', '#450084', '#450084'),
    dawn: p(false, '#f9f9f9', '#080808', '#ebebeb', '#333333', '#275fff4d', '#000000', '#24242414', '#794938', '#0b6125', '#811f24', '#5a525f', '#234a97', '#691c97', '#bf4f24'),
    textmate: p(false, '#ffffff', '#000000', '#f0f0f0', '#333333', '#b5d5ff', '#000000', '#0000000f', '#0000ff', '#036a07', '#0000cd', '#4c886b', '#318495', '#0000a2', '#0000a2'),
    solarized_light: p(false, '#fdf6e3', '#586e75', '#fbf1d3', '#333333', '#0736431a', '#000000', '#eee8d5', '#859900', '#2aa198', '#d33682', '#93a1a1', '#268bd2', '#b58900', '#268bd2'),
    tomorrow: p(false, '#ffffff', '#4d4d4c', '#f6f6f6', '#4d4d4c', '#d6d6d6', '#aeafad', '#efefef', '#8959a8', '#718c00', '#f5871f', '#8e908c', '#c82829', '#3e999f', '#4271ae'),
    github_dark: p(true, '#24292e', '#e1e4e8', '#24292e', '#6a737d', '#3392ff44', '#c8e1ff', '#2b3036', '#f97583', '#9ecbff', '#79b8ff', '#6a737d', '#ffab70', '#79b8ff', '#b392f0'),
    monokai: p(true, '#272822', '#f8f8f2', '#2f3129', '#8f908a', '#49483e', '#f8f8f0', '#202020', '#f92672', '#e6db74', '#ae81ff', '#75715e', '#fd971f', '#66d9ef', '#a6e22e'),
    dracula: p(true, '#282a36', '#f8f8f2', '#282a36', '#6272a4', '#44475a', '#f8f8f0', '#44475a80', '#ff79c6', '#f1fa8c', '#bd93f9', '#6272a4', '#ffb86c', '#66d9ef', '#50fa7b'),
    tomorrow_night: p(true, '#1d1f21', '#c5c8c6', '#25282c', '#c5c8c6', '#373b41', '#aeafad', '#282a2e', '#b294bb', '#b5bd68', '#de935f', '#969896', '#cc6666', '#8abeb7', '#81a2be'),
    solarized_dark: p(true, '#002b36', '#93a1a1', '#01313f', '#d0edf7', '#93a1a144', '#d30102', '#0d3440', '#859900', '#2aa198', '#d33682', '#657b83', '#268bd2', '#b58900', '#268bd2'),
    twilight: p(true, '#141414', '#f8f8f8', '#232323', '#e2e2e2', '#ddf0ff33', '#a7a7a7', '#ffffff0f', '#cda869', '#8f9d6a', '#cf6a4c', '#5f5a60', '#7587a6', '#f9ee98', '#9b703f'),
    vibrant_ink: p(true, '#0f0f0f', '#ffffff', '#1a1a1a', '#e2e2e2', '#6699cc', '#ffffff', '#333333', '#ff6600', '#66ff00', '#99cc99', '#9933cc', '#ffcc00', '#ffcc00', '#ffcc00')
};

export function paletteTheme(palette: Palette): Extension {
    return [
        EditorView.theme({
            '&': {color: palette.fg, backgroundColor: palette.bg, fontSize: '13px', height: '100%'},
            '.cm-scroller': {fontFamily: 'var(--font-mono)', lineHeight: '1.55'},
            '.cm-content': {caretColor: palette.cursor},
            '.cm-cursor': {borderLeftColor: palette.cursor},
            '&.cm-focused': {outline: 'none'},
            '.cm-gutters': {backgroundColor: palette.gutter, color: palette.gutterFg, border: 'none'},
            '.cm-activeLine, .cm-activeLineGutter': {backgroundColor: palette.activeLine},
            '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {backgroundColor: palette.selection},
            '.cm-selectionMatch': {backgroundColor: palette.selection}
        }, {dark: palette.dark}),
        syntaxHighlighting(HighlightStyle.define([
            {tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword], color: palette.keyword},
            {tag: [tags.string, tags.special(tags.string)], color: palette.string},
            {tag: [tags.number, tags.bool, tags.null, tags.atom], color: palette.number},
            {tag: [tags.comment, tags.lineComment, tags.blockComment], color: palette.comment, fontStyle: 'italic'},
            {tag: [tags.variableName, tags.special(tags.variableName)], color: palette.variable},
            {tag: [tags.propertyName, tags.attributeName], color: palette.property},
            {tag: [tags.definition(tags.variableName), tags.function(tags.variableName)], color: palette.definition}
        ]))
    ];
}
