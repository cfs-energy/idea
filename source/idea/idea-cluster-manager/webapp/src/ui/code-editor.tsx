import React, {forwardRef, useEffect, useId, useImperativeHandle, useRef, useState} from 'react';
import {cx, fire, NonCancelableEventHandler} from './core';
import {Spinner} from './feedback';
import {Button} from './actions';
import {Checkbox, FormField} from './forms';
import {Modal} from './overlays';
import {usePhone} from './media';
import type {EditorHandle} from './code-editor-cm';
import type {JsonProblem} from './code-editor-json';

export declare namespace CodeEditorProps {
    type Language = 'sh' | 'json' | 'text' | 'python' | 'yaml' | 'jinja2' | (string & {});
    interface Preferences {wrapLines?: boolean; theme?: string}
    interface Ref {focus(): void}
    interface Themes {light: ReadonlyArray<string>; dark: ReadonlyArray<string>}
}
export interface CodeEditorProps {
    value: string;
    language: CodeEditorProps.Language;
    onChange?: NonCancelableEventHandler<{value: string}>;
    /** theme undefined is the portal look, which follows the app theme */
    preferences?: CodeEditorProps.Preferences;
    onPreferencesChange?: NonCancelableEventHandler<CodeEditorProps.Preferences>;
    /** the editor themes offered in Preferences (names from code-editor-themes.ts) */
    themes?: CodeEditorProps.Themes;
    loading?: boolean;
    readOnly?: boolean;
    ariaLabel?: string;
    id?: string;
    editorContentHeight?: number;
}

const THEME_LABELS: Record<string, string> = {
    github_light_default: 'GitHub Light Default', chrome: 'Chrome', xcode: 'Xcode', dawn: 'Dawn', textmate: 'TextMate', solarized_light: 'Solarized Light', tomorrow: 'Tomorrow',
    github_dark: 'GitHub Dark', monokai: 'Monokai', dracula: 'Dracula', tomorrow_night: 'Tomorrow Night', solarized_dark: 'Solarized Dark', twilight: 'Twilight', vibrant_ink: 'Vibrant Ink'
};
const DEFAULT_THEMES: CodeEditorProps.Themes = {light: ['github_light_default'], dark: ['github_dark']};
export const ALL_EDITOR_THEMES: CodeEditorProps.Themes = {
    light: ['github_light_default', 'chrome', 'xcode', 'dawn', 'textmate', 'solarized_light', 'tomorrow'],
    dark: ['github_dark', 'monokai', 'dracula', 'tomorrow_night', 'solarized_dark', 'twilight', 'vibrant_ink']
};

export const CodeEditor = forwardRef<CodeEditorProps.Ref, CodeEditorProps>(function CodeEditor({value, language, onChange, preferences, onPreferencesChange, themes = DEFAULT_THEMES,
    loading, readOnly = false, ariaLabel = 'Code editor', id, editorContentHeight = 480}, ref) {
    const host = useRef<HTMLDivElement>(null);
    const editor = useRef<EditorHandle | null>(null);
    const [own, setOwn] = useState<CodeEditorProps.Preferences>({});
    const prefs = preferences ?? own;
    // a phone does not wrap: a wrapped token splits mid-word and its continuation reads as a new command; the line scrolls
    const phone = usePhone();
    const wrap = (prefs.wrapLines ?? false) && !phone;
    const theme = prefs.theme;
    // what the editor should show; read again once the lazily loaded editor exists, so nothing set before then is lost
    const latest = useRef({onChange, value, language, wrap, readOnly, theme});
    latest.current = {onChange, value, language, wrap, readOnly, theme};
    const [cursor, setCursor] = useState({line: 1, column: 1});
    const [failed, setFailed] = useState(false);
    const [dialog, setDialog] = useState<CodeEditorProps.Preferences | null>(null);
    const [pane, setPane] = useState(false);
    const paneId = useId(), themeId = useId();
    const [error, setError] = useState<JsonProblem | null>(null);
    useEffect(() => {
        if (language !== 'json') return setError(null);
        let live = true;
        import('./code-editor-json').then(({jsonProblem}) => live && setError(jsonProblem(value ?? '')), () => undefined);
        return () => {
            live = false;
        };
    }, [language, value]);
    useImperativeHandle(ref, () => ({focus: () => editor.current?.view.focus()}));

    useEffect(() => {
        let cancelled = false;
        if (loading || !host.current) return;
        import('./code-editor-cm').then(({createEditor}) => createEditor(host.current!, {
            ...latest.current, ariaLabel,
            onChange: next => fire(latest.current.onChange, {value: next}),
            onCursor: (line, column) => setCursor({line, column})
        })).then(handle => {
            if (cancelled) return handle.view.destroy();
            editor.current = handle;
            const now = latest.current;
            handle.setValue(now.value ?? '');
            handle.setWrap(now.wrap);
            handle.setReadOnly(now.readOnly);
            handle.setTheme(now.theme);
            return handle.setLanguage(now.language);
        }).catch(() => setFailed(true));
        return () => {
            cancelled = true;
            editor.current?.view.destroy();
            editor.current = null;
        };
        // created once per mount; later prop changes are applied by the effects below
    }, [loading]);
    useEffect(() => editor.current?.setValue(value ?? ''), [value]);
    useEffect(() => {
        editor.current?.setLanguage(language);
    }, [language]);
    useEffect(() => editor.current?.setWrap(wrap), [wrap]);
    useEffect(() => editor.current?.setReadOnly(readOnly), [readOnly]);
    useEffect(() => editor.current?.setTheme(theme), [theme]);
    useEffect(() => {
        if (!error) setPane(false);
    }, [error]);

    const jumpTo = (line: number, column: number) => {
        const view = editor.current?.view;
        if (!view) return;
        const target = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
        view.dispatch({selection: {anchor: Math.min(target.from + column - 1, target.to)}, scrollIntoView: true});
        view.focus();
    };

    if (loading) return <div className="ui-code ui-code--loading"><Spinner/> Loading editor</div>;
    return <div id={id} className={cx('ui-code')}>
        {failed && <textarea className="ui-control ui-textarea mono" aria-label={ariaLabel} value={value} readOnly={readOnly} rows={16} onChange={event => fire(onChange, {value: event.target.value})}/>}
        <div ref={host} className="ui-code__editor" style={{height: editorContentHeight}} hidden={failed}/>
        {pane && error && <div id={paneId} className="ui-code__pane" role="region" aria-label="Errors">
            <ul>
                <li><button type="button" className="ui-code__problem" onClick={() => jumpTo(error.line, error.column)}>
                    <span className="mono">Ln {error.line}, Col {error.column}</span> {error.message}
                </button></li>
            </ul>
        </div>}
        <div className="ui-code__status" role="group" aria-label="Status bar">
            {language === 'json' && <button type="button" className={cx('ui-code__tab', error && 'ui-code__tab--error')} disabled={!error}
                aria-expanded={pane} aria-controls={pane ? paneId : undefined} onClick={() => setPane(!pane)}>Errors: {error ? 1 : 0}</button>}
            <span className="mono">Ln {cursor.line}, Col {cursor.column}</span>
            <span className="mono">{language === 'sh' ? 'shell' : language}</span>
            <Button variant="inline-icon" iconName="settings" ariaLabel="Preferences" onClick={() => setDialog({wrapLines: wrap, theme})}/>
        </div>
        {dialog && <Modal visible header="Preferences" onDismiss={() => setDialog(null)}
            footer={<div className="ui-code__dialog-actions">
                <Button onClick={() => setDialog(null)}>Cancel</Button>
                <Button variant="primary" onClick={() => {
                    const next = {...prefs, ...dialog};
                    setOwn(next);
                    fire(onPreferencesChange, next);
                    setDialog(null);
                }}>Confirm</Button>
            </div>}>
            <div className="ui-code__dialog">
                <Checkbox checked={!!dialog.wrapLines} onChange={({detail}) => setDialog({...dialog, wrapLines: detail.checked})}>Wrap lines</Checkbox>
                <FormField label="Theme" controlId={themeId}>
                    <select id={themeId} className="ui-control ui-native-select" value={dialog.theme ?? ''} onChange={event => setDialog({...dialog, theme: event.target.value || undefined})}>
                        <option value="">Portal (follows the app theme)</option>
                        <optgroup label="Light themes">{themes.light.map(name => <option key={name} value={name}>{THEME_LABELS[name] ?? name}</option>)}</optgroup>
                        <optgroup label="Dark themes">{themes.dark.map(name => <option key={name} value={name}>{THEME_LABELS[name] ?? name}</option>)}</optgroup>
                    </select>
                </FormField>
            </div>
        </Modal>}
    </div>;
});
