import React, {createContext, forwardRef, ReactNode, useContext, useEffect, useId, useImperativeHandle, useRef, useState} from 'react';
import {cx, fire, KeyDetail, keyDetail, NonCancelableEventHandler, CancelableEventHandler, useScrollStrip} from './core';
import {Icon} from './icons';
import {Button} from './actions';

// --- FormField wiring: the control inside picks up its id, description and error ----------------
interface FieldContext {controlId?: string; describedBy?: string; invalid?: boolean}
export const FieldContextValue = createContext<FieldContext>({});
const Field = FieldContextValue;
const useField = (ariaLabel?: string) => {
    const field = useContext(Field);
    return {id: field.controlId, 'aria-describedby': field.describedBy, 'aria-invalid': field.invalid || undefined, 'aria-label': ariaLabel};
};

export interface FormFieldProps {
    label?: ReactNode;
    description?: ReactNode;
    constraintText?: ReactNode;
    errorText?: ReactNode;
    warningText?: ReactNode;
    info?: ReactNode;
    secondaryControl?: ReactNode;
    stretch?: boolean;
    controlId?: string;
    className?: string;
    children?: ReactNode;
}

export function FormField({label, description, constraintText, errorText, warningText, info, secondaryControl, stretch, controlId, className, children}: FormFieldProps) {
    const generated = useId();
    const id = controlId ?? `${generated}control`;
    const ids = {description: `${generated}desc`, constraint: `${generated}constraint`, error: `${generated}error`, warning: `${generated}warning`};
    const describedBy = [errorText && ids.error, !errorText && warningText && ids.warning, description && ids.description, constraintText && ids.constraint].filter(Boolean).join(' ') || undefined;
    return <div className={cx('ui-field', stretch && 'ui-field--stretch', className)}>
        {label && <div className="ui-field__label-row"><label className="ui-field__label" htmlFor={id}>{label}</label>{info && <span className="ui-field__info">{info}</span>}</div>}
        {description && <div id={ids.description} className="ui-field__description">{description}</div>}
        <div className="ui-field__control-row">
            <div className="ui-field__control"><Field.Provider value={{controlId: id, describedBy, invalid: !!errorText}}>{children}</Field.Provider></div>
            {secondaryControl && <div className="ui-field__secondary">{secondaryControl}</div>}
        </div>
        {errorText && <div id={ids.error} className="ui-field__error"><Icon name="status-negative" size="small"/><span>{errorText}</span></div>}
        {!errorText && warningText && <div id={ids.warning} className="ui-field__warning"><Icon name="status-warning" size="small"/><span>{warningText}</span></div>}
        {constraintText && <div id={ids.constraint} className="ui-field__constraint">{constraintText}</div>}
    </div>;
}

export interface FormProps {
    header?: ReactNode;
    actions?: ReactNode;
    secondaryActions?: ReactNode;
    errorText?: ReactNode;
    errorIconAriaLabel?: string;
    variant?: 'full-page' | 'embedded';
    children?: ReactNode;
}

export const Form = ({header, actions, secondaryActions, errorText, errorIconAriaLabel = 'Error', variant = 'full-page', children}: FormProps) =>
    <div className={cx('ui-form', `ui-form--${variant}`)}>
        {header && <div className="ui-form__header">{header}</div>}
        {children}
        {errorText && <div className="ui-form__error" role="alert"><Icon name="status-negative" ariaLabel={errorIconAriaLabel}/><span>{errorText}</span></div>}
        {(actions || secondaryActions) && <div className="ui-form__footer"><div>{secondaryActions}</div><div className="ui-form__actions">{actions}</div></div>}
    </div>;

// --- Input ---------------------------------------------------------------------------------------
export declare namespace InputProps {
    type Type = 'text' | 'password' | 'search' | 'number' | 'email' | 'url' | 'visualSearch';
    type InputMode = 'none' | 'text' | 'decimal' | 'numeric' | 'tel' | 'search' | 'email' | 'url';
    interface Ref {focus(): void; select(): void}
    type KeyDetail = import('./core').KeyDetail;
    interface ChangeDetail {value: string}
}
export interface InputProps {
    value: string;
    onChange?: NonCancelableEventHandler<InputProps.ChangeDetail>;
    onKeyDown?: CancelableEventHandler<KeyDetail>;
    onKeyUp?: CancelableEventHandler<KeyDetail>;
    onBlur?: NonCancelableEventHandler;
    onFocus?: NonCancelableEventHandler;
    type?: InputProps.Type;
    inputMode?: InputProps.InputMode;
    placeholder?: string;
    disabled?: boolean;
    readOnly?: boolean;
    invalid?: boolean;
    warning?: boolean;
    ariaLabel?: string;
    ariaRequired?: boolean;
    autoComplete?: boolean | string;
    autoFocus?: boolean;
    spellcheck?: boolean;
    name?: string;
    step?: number;
    list?: string;
    controlId?: string;
    className?: string;
    /** new: a unit shown inside the input at its end ("GB"), read after the value */
    suffix?: string;
}

export const Input = forwardRef<InputProps.Ref, InputProps>(function Input(props, ref) {
    const {value, onChange, onKeyDown, onKeyUp, onBlur, onFocus, type = 'text', inputMode, placeholder, disabled, readOnly, invalid, warning, ariaLabel, ariaRequired,
        autoComplete = true, autoFocus, spellcheck, name, step, list, controlId, className, suffix} = props;
    const input = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => ({focus: () => input.current?.focus(), select: () => input.current?.select()}));
    const field = useField(ariaLabel);
    const search = type === 'search' || type === 'visualSearch';
    return <span className={cx('ui-input', search && 'ui-input--search', suffix && 'ui-input--suffix', className)} style={suffix ? {'--ui-input-suffix': `${suffix.length + 3}ch`} as React.CSSProperties : undefined}>
        {search && <Icon name="search" className="ui-input__icon"/>}
        <input ref={input} {...field} id={controlId ?? field.id} aria-invalid={invalid || field['aria-invalid']} aria-required={ariaRequired}
            className={cx('ui-control', warning && 'ui-control--warning')} type={type === 'visualSearch' ? 'search' : type} inputMode={inputMode}
            value={value ?? ''} placeholder={placeholder} disabled={disabled} readOnly={readOnly} name={name} step={step} list={list}
            autoComplete={autoComplete === true ? 'on' : autoComplete === false ? 'off' : autoComplete} autoFocus={autoFocus} spellCheck={spellcheck}
            onChange={event => fire(onChange, {value: event.target.value})}
            onKeyDown={event => fire(onKeyDown, keyDetail(event), event)} onKeyUp={event => fire(onKeyUp, keyDetail(event), event)}
            onBlur={() => fire(onBlur, {})} onFocus={() => fire(onFocus, {})}/>
        {suffix && <span className="ui-input__suffix">{suffix}</span>}
    </span>;
});

export interface TextareaProps {
    value: string;
    onChange?: NonCancelableEventHandler<{value: string}>;
    onKeyDown?: CancelableEventHandler<KeyDetail>;
    onBlur?: NonCancelableEventHandler;
    placeholder?: string;
    disabled?: boolean;
    readOnly?: boolean;
    invalid?: boolean;
    rows?: number;
    ariaLabel?: string;
    autoFocus?: boolean;
    spellcheck?: boolean;
    name?: string;
}

export function Textarea({value, onChange, onKeyDown, onBlur, placeholder, disabled, readOnly, invalid, rows = 3, ariaLabel, autoFocus, spellcheck, name}: TextareaProps) {
    const field = useField(ariaLabel);
    return <textarea {...field} aria-invalid={invalid || field['aria-invalid']} className="ui-control ui-textarea" value={value ?? ''} rows={rows} placeholder={placeholder}
        disabled={disabled} readOnly={readOnly} autoFocus={autoFocus} spellCheck={spellcheck} name={name}
        onChange={event => fire(onChange, {value: event.target.value})} onKeyDown={event => fire(onKeyDown, keyDetail(event), event)} onBlur={() => fire(onBlur, {})}/>;
}

// --- Checkbox, Toggle ----------------------------------------------------------------------------
export interface CheckboxProps {
    checked: boolean;
    indeterminate?: boolean;
    onChange?: NonCancelableEventHandler<{checked: boolean; indeterminate: false}>;
    disabled?: boolean;
    readOnly?: boolean;
    description?: ReactNode;
    ariaLabel?: string;
    name?: string;
    children?: ReactNode;
}

export function Checkbox({checked, indeterminate, onChange, disabled, readOnly, description, ariaLabel, name, children}: CheckboxProps) {
    const box = useRef<HTMLInputElement>(null);
    const field = useField(ariaLabel);
    const descId = useId();
    useEffect(() => {
        if (box.current) box.current.indeterminate = !!indeterminate;
    }, [indeterminate]);
    return <label className={cx('ui-check', disabled && 'ui-check--disabled')}>
        <input ref={box} {...field} aria-describedby={[field['aria-describedby'], description && descId].filter(Boolean).join(' ') || undefined}
            type="checkbox" className="ui-check__box" checked={checked} disabled={disabled} name={name}
            onChange={event => !readOnly && fire(onChange, {checked: event.target.checked, indeterminate: false})}/>
        {(children || description) && <span className="ui-check__label">{children}{description && <span id={descId} className="ui-check__description">{description}</span>}</span>}
    </label>;
}

export interface ToggleProps extends Omit<CheckboxProps, 'indeterminate' | 'onChange'> {
    onChange?: NonCancelableEventHandler<{checked: boolean}>;
}

export function Toggle({checked, onChange, disabled, readOnly, description, ariaLabel, name, children}: ToggleProps) {
    const field = useField(ariaLabel);
    const descId = useId();
    return <label className={cx('ui-toggle', disabled && 'ui-check--disabled')}>
        <input {...field} aria-describedby={[field['aria-describedby'], description && descId].filter(Boolean).join(' ') || undefined}
            type="checkbox" role="switch" className="ui-toggle__input" checked={checked} disabled={disabled} name={name}
            onChange={event => !readOnly && fire(onChange, {checked: event.target.checked})}/>
        <span className="ui-toggle__track" aria-hidden="true"><span className="ui-toggle__thumb"/></span>
        {(children || description) && <span className="ui-check__label">{children}{description && <span id={descId} className="ui-check__description">{description}</span>}</span>}
    </label>;
}

// --- RadioGroup, Tiles, SegmentedControl ---------------------------------------------------------
export interface RadioGroupItem {value: string; label: ReactNode; description?: ReactNode; disabled?: boolean; image?: ReactNode}
export interface RadioGroupProps {
    value: string | null;
    items: ReadonlyArray<RadioGroupItem>;
    onChange?: NonCancelableEventHandler<{value: string}>;
    name?: string;
    ariaLabel?: string;
    ariaRequired?: boolean;
    readOnly?: boolean;
}

function Radios({value, items, onChange, name, ariaLabel, ariaRequired, readOnly, tiles, columns}: RadioGroupProps & {tiles?: boolean; columns?: number}) {
    const generated = useId();
    const field = useContext(Field);
    const group = name ?? generated;
    return <div role="radiogroup" id={field.controlId} aria-label={ariaLabel} aria-describedby={field.describedBy} aria-required={ariaRequired}
        className={cx(tiles ? 'ui-tiles' : 'ui-radios')} style={tiles ? {'--cols': columns ?? 2} as React.CSSProperties : undefined}>
        {items.map(item => <label key={item.value} className={cx(tiles ? 'ui-tile' : 'ui-radio', item.value === value && 'ui-tile--checked', item.disabled && 'ui-check--disabled')}>
            <input type="radio" className="ui-radio__input" name={group} value={item.value} checked={item.value === value} disabled={item.disabled}
                onChange={() => !readOnly && fire(onChange, {value: item.value})}/>
            <span className="ui-check__label">{item.label}{item.description && <span className="ui-check__description">{item.description}</span>}</span>
            {tiles && item.image && <span className="ui-tile__image">{item.image}</span>}
        </label>)}
    </div>;
}

export const RadioGroup = (props: RadioGroupProps) => <Radios {...props}/>;
export const Tiles = (props: RadioGroupProps & {columns?: number}) => <Radios {...props} tiles/>;

export interface SegmentedControlProps {
    options: ReadonlyArray<{id: string; text?: string; iconName?: import('./icons').IconName; iconAlt?: string; disabled?: boolean}>;
    selectedId: string | null;
    onChange?: NonCancelableEventHandler<{selectedId: string}>;
    label?: string;
}

export function SegmentedControl({options, selectedId, onChange, label}: SegmentedControlProps) {
    const box = useRef<HTMLDivElement>(null);
    // one line that scrolls sideways when narrow, fading at the edge with more, the selected option kept in sight
    const more = useScrollStrip(box, '[aria-pressed="true"]', selectedId, options.length);
    return <div ref={box} role="group" aria-label={label} aria-describedby={useContext(Field).describedBy}
        className={cx('ui-segmented', more.start && 'ui-segmented--more-start', more.end && 'ui-segmented--more-end')}>
        {options.map(option => <button key={option.id} type="button" className="ui-segmented__option" aria-pressed={option.id === selectedId} disabled={option.disabled}
            aria-label={!option.text ? option.iconAlt : undefined} onClick={() => option.id !== selectedId && fire(onChange, {selectedId: option.id})}>
            {option.iconName && <Icon name={option.iconName}/>}{option.text}
        </button>)}
    </div>;
}

// --- Dates and times: native inputs -------------------------------------------------------------
export interface TimeInputProps {
    value: string;
    onChange?: NonCancelableEventHandler<{value: string}>;
    format?: 'hh' | 'hh:mm' | 'hh:mm:ss';
    disabled?: boolean;
    readOnly?: boolean;
    ariaLabel?: string;
    placeholder?: string;
    use24Hour?: boolean;
}

export function TimeInput({value, onChange, format = 'hh:mm:ss', disabled, readOnly, ariaLabel}: TimeInputProps) {
    const field = useField(ariaLabel);
    const parts = format.split(':').length;
    return <input {...field} type="time" className="ui-control ui-time" step={parts === 3 ? 1 : 60} value={value ? value.split(':').slice(0, Math.max(2, parts)).join(':') : ''}
        disabled={disabled} readOnly={readOnly}
        onChange={event => fire(onChange, {value: parts === 1 ? event.target.value.slice(0, 2) : event.target.value})}/>;
}

export interface DatePickerProps {
    value: string;
    onChange?: NonCancelableEventHandler<{value: string}>;
    isDateEnabled?: (date: Date) => boolean;
    disabled?: boolean;
    readOnly?: boolean;
    autoFocus?: boolean;
    ariaLabel?: string;
    placeholder?: string;
    min?: string;
    max?: string;
}

const localDate = (value: string) => new Date(`${value}T00:00:00`);

export function DatePicker({value, onChange, isDateEnabled, disabled, readOnly, autoFocus, ariaLabel, min, max}: DatePickerProps) {
    const field = useField(ariaLabel);
    return <input {...field} type="date" className="ui-control ui-date" value={value ?? ''} min={min} max={max} disabled={disabled} readOnly={readOnly} autoFocus={autoFocus}
        onChange={event => {
            const next = event.target.value;
            if (next && isDateEnabled && !isDateEnabled(localDate(next))) return;
            fire(onChange, {value: next});
        }}/>;
}

export declare namespace DateRangePickerProps {
    interface AbsoluteValue {type: 'absolute'; startDate: string; endDate: string}
    interface RelativeValue {type: 'relative'; key?: string; amount: number; unit: 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'}
    type Value = AbsoluteValue | RelativeValue;
    type RelativeOption = RelativeValue & {key: string};
    type ValidationResult = {valid: true} | {valid: false; errorMessage: string};
    interface ChangeDetail {value: Value | null}
}
export interface DateRangePickerProps {
    value: DateRangePickerProps.Value | null;
    onChange?: NonCancelableEventHandler<DateRangePickerProps.ChangeDetail>;
    relativeOptions?: ReadonlyArray<DateRangePickerProps.RelativeOption>;
    isValidRange?: (value: DateRangePickerProps.Value | null) => DateRangePickerProps.ValidationResult;
    isDateEnabled?: (date: Date) => boolean;
    dateDisabledReason?: (date: Date) => string;
    /** latest date the inputs offer (YYYY-MM-DD), so the native picker greys out the rest */
    maxDate?: string;
    dateOnly?: boolean;
    rangeSelectorMode?: 'default' | 'absolute-only' | 'relative-only';
    showClearButton?: boolean;
    placeholder?: string;
    ariaLabel?: string;
    disabled?: boolean;
    i18nStrings?: {startDateLabel?: string; endDateLabel?: string; clearButtonLabel?: string; [key: string]: unknown};
}

type Unit = DateRangePickerProps.RelativeValue['unit'];
const UNITS: Unit[] = ['second', 'minute', 'hour', 'day', 'week', 'month', 'year'];
const DATE_UNITS: Unit[] = ['day', 'week', 'month', 'year'];
const plural = (amount: number, unit: Unit) => amount === 1 ? unit : `${unit}s`;
const relativeLabel = (option: DateRangePickerProps.RelativeValue) => `Last ${option.amount === 1 ? '' : `${option.amount} `}${plural(option.amount, option.unit)}`;
const CUSTOM_RELATIVE = 'custom-relative', ABSOLUTE = 'absolute';

/** Preset relative ranges, a custom "last N units" range, and an absolute range on two native date or date-time inputs. */
export function DateRangePicker({value, onChange, relativeOptions = [], isValidRange, isDateEnabled, dateDisabledReason, maxDate, dateOnly, rangeSelectorMode = 'default',
    showClearButton = true, ariaLabel, disabled, i18nStrings = {}}: DateRangePickerProps) {
    const field = useContext(Field);
    const id = useId();
    const relative = rangeSelectorMode !== 'absolute-only';
    const absolute = rangeSelectorMode !== 'relative-only';
    const units = dateOnly ? DATE_UNITS : UNITS;
    const modeOf = (current: DateRangePickerProps.Value | null) => current?.type === 'absolute' ? ABSOLUTE
        : current?.type === 'relative' ? (relativeOptions.some(option => option.key === current.key) ? current.key! : CUSTOM_RELATIVE)
        : absolute && (!relative || relativeOptions.length === 0) ? ABSOLUTE : '';
    // the shown mode is local, so choosing Custom range opens the inputs before any date is picked
    const [mode, setMode] = useState(() => modeOf(value));
    const [draft, setDraft] = useState({start: value?.type === 'absolute' ? value.startDate : '', end: value?.type === 'absolute' ? value.endDate : ''});
    const [custom, setCustom] = useState({amount: value?.type === 'relative' ? String(value.amount) : '1', unit: value?.type === 'relative' ? value.unit : units[Math.min(2, units.length - 1)]});
    const [error, setError] = useState<string>();
    useEffect(() => {
        if (value?.type === 'absolute') setDraft({start: value.startDate, end: value.endDate});
        if (value?.type === 'relative') setCustom({amount: String(value.amount), unit: value.unit});
        if (value != null) setMode(modeOf(value));
        // modeOf only reads relativeOptions, which callers pass as literals
    }, [value]);
    const toInput = (iso: string) => dateOnly ? iso.slice(0, 10) : iso.slice(0, 16);
    const fromInput = (raw: string) => dateOnly || !raw ? raw : `${raw}:00`;
    const report = (next: DateRangePickerProps.Value) => {
        const result = isValidRange?.(next) ?? {valid: true};
        if (!result.valid) return setError(result.errorMessage);
        setError(undefined);
        fire(onChange, {value: next});
    };
    const commit = (start: string, end: string) => {
        setDraft({start, end});
        if (!start || !end) return setError(undefined);
        for (const day of [start, end]) {
            const date = localDate(day.slice(0, 10));
            if (isDateEnabled && !isDateEnabled(date)) return setError(dateDisabledReason?.(date) ?? 'This date is not available.');
        }
        report({type: 'absolute', startDate: start, endDate: end});
    };
    const commitCustom = (amount: string, unit: Unit) => {
        setCustom({amount, unit});
        const count = Number(amount);
        if (!Number.isInteger(count) || count < 1) return setError('Enter a whole number of at least 1.');
        report({type: 'relative', amount: count, unit});
    };
    const startLabel = i18nStrings.startDateLabel ?? 'Start date', endLabel = i18nStrings.endDateLabel ?? 'End date';
    const max = maxDate && (dateOnly ? maxDate : `${maxDate}T23:59`);
    return <div className="ui-daterange" role="group" aria-label={ariaLabel} aria-describedby={[field.describedBy, error && `${id}err`].filter(Boolean).join(' ') || undefined}>
        {relative && <select className="ui-control ui-native-select" aria-label="Range" disabled={disabled} value={mode}
            onChange={event => {
                const next = event.target.value;
                setMode(next);
                setError(undefined);
                const option = relativeOptions.find(item => item.key === next);
                if (option) fire(onChange, {value: option});
                else if (next === CUSTOM_RELATIVE) commitCustom(custom.amount, custom.unit);
                else if (next === ABSOLUTE) commit(draft.start, draft.end);
            }}>
            {mode === '' && <option value="">Choose a range</option>}
            {relativeOptions.map(option => <option key={option.key} value={option.key}>{relativeLabel(option)}</option>)}
            <option value={CUSTOM_RELATIVE}>Custom relative range</option>
            {absolute && <option value={ABSOLUTE}>Custom range</option>}
        </select>}
        {mode === CUSTOM_RELATIVE && <>
            <span className="ui-daterange__dash">Last</span>
            <input type="number" min={1} step={1} className="ui-control ui-daterange__amount" aria-label="Duration" disabled={disabled}
                value={custom.amount} onChange={event => commitCustom(event.target.value, custom.unit)}/>
            <select className="ui-control ui-native-select" aria-label="Unit of time" disabled={disabled} value={custom.unit}
                onChange={event => commitCustom(custom.amount, event.target.value as Unit)}>
                {units.map(unit => <option key={unit} value={unit}>{plural(Number(custom.amount) || 2, unit)}</option>)}
            </select>
        </>}
        {mode === ABSOLUTE && <>
            <input type={dateOnly ? 'date' : 'datetime-local'} className="ui-control ui-date" aria-label={startLabel} disabled={disabled} max={max}
                value={toInput(draft.start)} onChange={event => commit(fromInput(event.target.value), draft.end)}/>
            <span className="ui-daterange__dash" aria-hidden="true">–</span>
            <input type={dateOnly ? 'date' : 'datetime-local'} className="ui-control ui-date" aria-label={endLabel} disabled={disabled} max={max}
                value={toInput(draft.end)} onChange={event => commit(draft.start, fromInput(event.target.value))}/>
        </>}
        {showClearButton && value != null && <Button variant="inline-icon" iconName="close" ariaLabel={i18nStrings.clearButtonLabel ?? 'Clear range'} onClick={() => {
            setDraft({start: '', end: ''});
            setError(undefined);
            setMode(modeOf(null));
            fire(onChange, {value: null});
        }}/>}
        {error && <span id={`${id}err`} className="ui-field__error" role="alert"><Icon name="status-negative" size="small"/>{error}</span>}
    </div>;
}

// --- Autosuggest: an input with a native datalist ------------------------------------------------
export interface AutosuggestProps extends Omit<InputProps, 'list' | 'type'> {
    options?: ReadonlyArray<{value: string; label?: string; description?: string}>;
    enteredTextLabel?: (value: string) => string;
    statusType?: 'pending' | 'loading' | 'finished' | 'error';
    filteringType?: 'auto' | 'manual' | 'none';
    onLoadItems?: NonCancelableEventHandler<{filteringText: string; firstPage: boolean; samePage: boolean}>;
    loadingText?: string;
}

export const Autosuggest = forwardRef<InputProps.Ref, AutosuggestProps>(function Autosuggest({options = [], enteredTextLabel, statusType, filteringType, onLoadItems, loadingText, onChange, ...input}, ref) {
    const listId = useId();
    return <>
        <Input ref={ref} {...input} list={listId} onChange={event => {
            onChange?.(event);
            fire(onLoadItems, {filteringText: event.detail.value, firstPage: true, samePage: false});
        }}/>
        <datalist id={listId}>{options.map(option => <option key={option.value} value={option.value} label={option.label ?? option.description}/>)}</datalist>
        {statusType === 'loading' && <span className="ui-sr-only" role="status">{loadingText ?? 'Loading'}</span>}
    </>;
});

// --- TagEditor ----------------------------------------------------------------------------------
export declare namespace TagEditorProps {
    interface Tag {key: string; value: string; existing: boolean; markedForRemoval?: boolean}
    interface ChangeDetail {tags: ReadonlyArray<Tag>; valid: boolean}
}
export interface TagEditorProps {
    tags: ReadonlyArray<TagEditorProps.Tag>;
    onChange?: NonCancelableEventHandler<TagEditorProps.ChangeDetail>;
    tagLimit?: number;
    loading?: boolean;
    i18nStrings?: {keyHeader?: string; valueHeader?: string; addButton?: string; removeButton?: string; undoButton?: string; tagLimit?: (available: number, limit: number) => string; [key: string]: unknown};
}

export const tagError = (tag: TagEditorProps.Tag, tags: ReadonlyArray<TagEditorProps.Tag>): string | undefined => {
    if (tag.markedForRemoval) return;
    if (!tag.key.trim()) return 'Enter a key.';
    if (tag.key.length > 128) return 'Keys are at most 128 characters.';
    if (tag.value.length > 256) return 'Values are at most 256 characters.';
    if (tags.filter(other => !other.markedForRemoval && other.key === tag.key).length > 1) return 'Each key can be used once.';
};

export function TagEditor({tags, onChange, tagLimit = 50, loading, i18nStrings = {}}: TagEditorProps) {
    const update = (next: TagEditorProps.Tag[]) => fire(onChange, {tags: next, valid: next.every(tag => !tagError(tag, next))});
    const active = tags.filter(tag => !tag.markedForRemoval).length;
    const keyLabel = i18nStrings.keyHeader ?? 'Key', valueLabel = i18nStrings.valueHeader ?? 'Value';
    return <div className="ui-tags" aria-busy={loading || undefined}>
        {tags.map((tag, index) => {
            const error = tagError(tag, tags);
            const set = (patch: Partial<TagEditorProps.Tag>) => update(tags.map((other, i) => i === index ? {...other, ...patch} : other));
            return <div key={index} className={cx('ui-tags__row', tag.markedForRemoval && 'ui-tags__row--removed')}>
                <FormField label={index === 0 ? keyLabel : undefined} errorText={error}>
                    <Input value={tag.key} ariaLabel={index === 0 ? undefined : `${keyLabel} ${index + 1}`} disabled={tag.existing || tag.markedForRemoval} onChange={({detail}) => set({key: detail.value})}/>
                </FormField>
                <FormField label={index === 0 ? valueLabel : undefined}>
                    <Input value={tag.value} ariaLabel={index === 0 ? undefined : `${valueLabel} ${index + 1}`} disabled={tag.markedForRemoval} onChange={({detail}) => set({value: detail.value})}/>
                </FormField>
                {tag.markedForRemoval
                    ? <Button onClick={() => set({markedForRemoval: false})}>{i18nStrings.undoButton ?? 'Undo'}</Button>
                    : <Button ariaLabel={`${i18nStrings.removeButton ?? 'Remove'} ${tag.key || `tag ${index + 1}`}`} onClick={() => tag.existing ? set({markedForRemoval: true}) : update(tags.filter((_, i) => i !== index))}>{i18nStrings.removeButton ?? 'Remove'}</Button>}
            </div>;
        })}
        <div className="ui-tags__footer">
            <Button iconName="add-plus" disabled={active >= tagLimit} onClick={() => update([...tags, {key: '', value: '', existing: false}])}>{i18nStrings.addButton ?? 'Add tag'}</Button>
            <span className="ui-field__constraint">{i18nStrings.tagLimit?.(tagLimit - active, tagLimit) ?? `You can add ${tagLimit - active} more.`}</span>
        </div>
    </div>;
}
