// Select and Multiselect: a button that opens a listbox (WAI-ARIA APG select-only combobox), with an
// optional filter box. Arrows, Home/End, type to jump, Enter to choose, Escape to close.
import React, {forwardRef, ReactNode, useCallback, useContext, useEffect, useId, useImperativeHandle, useMemo, useRef, useState} from 'react';
import {cx, fire, NonCancelableEventHandler, step, typeahead, useAnchoredPosition, useOutsidePress} from './core';
import {Icon, IconName} from './icons';
import {FieldContextValue} from './forms';

export declare namespace SelectProps {
    interface Option {
        value?: string;
        label?: string;
        description?: string;
        labelTag?: string;
        tags?: ReadonlyArray<string>;
        filteringTags?: ReadonlyArray<string>;
        iconName?: IconName;
        /** an inline mark the icon set does not have (the availability bars) */
        iconSvg?: ReactNode;
        disabled?: boolean;
    }
    interface OptionGroup extends Option {options: ReadonlyArray<Option>}
    type Options = ReadonlyArray<Option | OptionGroup>;
    interface Ref {focus(): void}
    interface ChangeDetail {selectedOption: Option}
    type StatusType = 'pending' | 'loading' | 'finished' | 'error';
}
export declare namespace MultiselectProps {
    type Option = SelectProps.Option;
    type Options = SelectProps.Options;
    interface ChangeDetail {selectedOptions: ReadonlyArray<Option>}
}

interface Shared {
    options: SelectProps.Options;
    disabled?: boolean;
    readOnly?: boolean;
    invalid?: boolean;
    ariaLabel?: string;
    placeholder?: string;
    empty?: ReactNode;
    noMatch?: ReactNode;
    statusType?: SelectProps.StatusType;
    loadingText?: string;
    errorText?: string;
    filteringType?: 'none' | 'auto' | 'manual';
    filteringPlaceholder?: string;
    filteringAriaLabel?: string;
    onLoadItems?: NonCancelableEventHandler<{filteringText: string; firstPage: boolean; samePage: boolean}>;
    controlId?: string;
}
export interface SelectProps extends Shared {
    selectedOption: SelectProps.Option | null;
    onChange?: NonCancelableEventHandler<SelectProps.ChangeDetail>;
    triggerVariant?: 'label' | 'option';
}
export interface MultiselectProps extends Shared {
    selectedOptions: ReadonlyArray<SelectProps.Option>;
    onChange?: NonCancelableEventHandler<MultiselectProps.ChangeDetail>;
    hideTokens?: boolean;
    deselectAriaLabel?: (option: SelectProps.Option) => string;
    tokenLimit?: number;
}

type Row = {option: SelectProps.Option; group?: string; disabled: boolean};
const rowsOf = (options: SelectProps.Options): Row[] => options.flatMap(entry => 'options' in entry
    ? entry.options.map(option => ({option, group: entry.label, disabled: !!entry.disabled || !!option.disabled}))
    : [{option: entry, disabled: !!entry.disabled}]);
const labelOf = (option: SelectProps.Option) => option.label ?? option.value ?? '';
const matches = (option: SelectProps.Option, text: string) => !text || [option.label, option.value, option.description, option.labelTag, ...(option.tags ?? []), ...(option.filteringTags ?? [])]
    .some(field => field?.toLowerCase().includes(text.toLowerCase()));

function useListbox(props: Shared & {multi: boolean; isSelected: (option: SelectProps.Option) => boolean; onPick: (option: SelectProps.Option) => void}, ref: React.ForwardedRef<SelectProps.Ref>) {
    const {options, filteringType = 'none', onLoadItems} = props;
    const [open, setOpen] = useState(false);
    const [filter, setFilter] = useState('');
    const [active, setActive] = useState(-1);
    const trigger = useRef<HTMLButtonElement>(null);
    const popup = useRef<HTMLDivElement>(null);
    const list = useRef<HTMLUListElement>(null);
    const filterInput = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => ({focus: () => trigger.current?.focus()}));
    const all = useMemo(() => rowsOf(options), [options]);
    const rows = useMemo(() => filteringType === 'auto' ? all.filter(row => matches(row.option, filter)) : all, [all, filter, filteringType]);
    const isDisabled = useCallback((index: number) => rows[index]?.disabled ?? true, [rows]);
    const style = useAnchoredPosition(trigger, open);
    const close = useCallback((refocus = true) => {
        setOpen(false);
        setFilter('');
        if (refocus) trigger.current?.focus();
    }, []);
    useOutsidePress([trigger, popup], useCallback(() => close(false), [close]), open);
    const openList = (from: 'first' | 'last' | 'selected') => {
        if (props.disabled || props.readOnly) return;
        const selected = rows.findIndex(row => props.isSelected(row.option));
        setActive(from === 'last' ? step(rows.length, -1, rows.length, isDisabled) : from === 'selected' && selected >= 0 ? selected : step(-1, 1, rows.length, isDisabled));
        setOpen(true);
        fire(onLoadItems, {filteringText: '', firstPage: true, samePage: false});
    };
    useEffect(() => {
        if (!open) return;
        (filteringType !== 'none' ? filterInput.current : list.current)?.focus();
    }, [open, filteringType]);
    useEffect(() => {
        list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({block: 'nearest'});
    }, [active]);
    const pick = (index: number) => {
        const row = rows[index];
        if (!row || row.disabled) return;
        props.onPick(row.option);
        if (!props.multi) close();
    };
    const onKeyDown = (event: React.KeyboardEvent) => {
        const typing = event.target === filterInput.current;
        if (event.key === 'ArrowDown') setActive(step(active, 1, rows.length, isDisabled));
        else if (event.key === 'ArrowUp') setActive(step(active, -1, rows.length, isDisabled));
        else if (event.key === 'Home' && !typing) setActive(step(-1, 1, rows.length, isDisabled));
        else if (event.key === 'End' && !typing) setActive(step(rows.length, -1, rows.length, isDisabled));
        else if (event.key === 'Enter' || (event.key === ' ' && !typing)) pick(active);
        else if (event.key === 'Escape') close();
        else if (event.key === 'Tab') { close(false); return; }
        else if (!typing && event.key.length === 1 && /\S/.test(event.key)) setActive(typeahead(event.key, active, rows.map(row => labelOf(row.option)), isDisabled));
        else return;
        event.preventDefault();
        event.stopPropagation();
    };
    return {open, setOpen, filter, setFilter, active, setActive, rows, trigger, popup, list, filterInput, style, close, openList, pick, onKeyDown};
}

function Popup({state, props, listId, multi, isSelected}: {state: ReturnType<typeof useListbox>; props: Shared; listId: string; multi: boolean; isSelected: (o: SelectProps.Option) => boolean}) {
    const {rows, active} = state;
    const status = props.statusType === 'loading' ? <li className="ui-listbox__status" role="presentation"><Icon name="spinner"/>{props.loadingText ?? 'Loading'}</li>
        : props.statusType === 'error' ? <li className="ui-listbox__status ui-tone--danger" role="presentation">{props.errorText ?? 'Could not load options'}</li> : null;
    let group: string | undefined;
    return <div ref={state.popup} className="ui-popup ui-listbox-popup" style={state.style} onKeyDown={state.onKeyDown}>
        {props.filteringType && props.filteringType !== 'none' && <span className="ui-input ui-input--search ui-listbox__filter">
            <Icon name="search" className="ui-input__icon"/>
            <input ref={state.filterInput} className="ui-control" type="search" value={state.filter} placeholder={props.filteringPlaceholder ?? 'Find'}
                aria-label={props.filteringAriaLabel ?? 'Filter options'} role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
                aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
                onChange={event => {
                    state.setFilter(event.target.value);
                    state.setActive(0);
                    fire(props.onLoadItems, {filteringText: event.target.value, firstPage: true, samePage: false});
                }}/>
        </span>}
        <ul ref={state.list} id={listId} role="listbox" tabIndex={-1} className="ui-listbox" aria-multiselectable={multi || undefined}
            aria-label={props.ariaLabel} aria-activedescendant={active >= 0 && rows[active] ? `${listId}-${active}` : undefined}>
            {rows.map((row, index) => {
                const heading = row.group !== group ? (group = row.group) : undefined;
                const selected = isSelected(row.option);
                return <React.Fragment key={`${row.group ?? ''}${row.option.value ?? row.option.label}`}>
                    {heading && <li role="presentation" className="ui-listbox__group">{heading}</li>}
                    <li id={`${listId}-${index}`} data-index={index} role="option" aria-selected={selected} aria-disabled={row.disabled || undefined}
                        className={cx('ui-listbox__option', index === active && 'ui-listbox__option--active', row.disabled && 'ui-listbox__option--disabled')}
                        onMouseDown={event => event.preventDefault()} onMouseEnter={() => !row.disabled && state.setActive(index)} onClick={() => state.pick(index)}>
                        {multi && <span className={cx('ui-listbox__check', selected && 'ui-listbox__check--on')} aria-hidden="true">{selected && <Icon name="check" size="small"/>}</span>}
                        {row.option.iconSvg ? <span className="ui-icon" aria-hidden="true">{row.option.iconSvg}</span> : row.option.iconName && <Icon name={row.option.iconName}/>}
                        <span className="ui-listbox__text">
                            <span className="ui-listbox__label">{labelOf(row.option)}{row.option.labelTag && <span className="ui-listbox__tag mono">{row.option.labelTag}</span>}</span>
                            {row.option.description && <span className="ui-listbox__description">{row.option.description}</span>}
                            {row.option.tags && <span className="ui-listbox__description mono">{row.option.tags.join(' · ')}</span>}
                        </span>
                        {!multi && selected && <Icon name="check" className="ui-listbox__tick"/>}
                    </li>
                </React.Fragment>;
            })}
            {!status && rows.length === 0 && <li className="ui-listbox__status" role="presentation">{state.filter ? props.noMatch ?? 'No matches' : props.empty ?? 'No options'}</li>}
            {status}
        </ul>
    </div>;
}

function Trigger({state, props, listId, children}: {state: ReturnType<typeof useListbox>; props: Shared; listId: string; children: ReactNode}) {
    const field = useContext(FieldContextValue);
    return <button ref={state.trigger} type="button" id={props.controlId ?? field.controlId} className={cx('ui-control', 'ui-select__trigger', (props.invalid || field.invalid) && 'ui-control--invalid')}
        aria-haspopup="listbox" aria-expanded={state.open} aria-controls={state.open ? listId : undefined}
        aria-label={props.ariaLabel} aria-describedby={field.describedBy} aria-invalid={props.invalid || field.invalid || undefined}
        disabled={props.disabled} aria-readonly={props.readOnly || undefined}
        onClick={() => state.open ? state.close() : state.openList('selected')}
        onKeyDown={event => {
            if (state.open) return state.onKeyDown(event);
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                state.openList(event.key === 'ArrowUp' ? 'last' : 'selected');
            }
        }}>
        <span className="ui-select__value">{children}</span>
        <Icon name="angle-down" className="ui-select__chevron"/>
    </button>;
}

export const Select = forwardRef<SelectProps.Ref, SelectProps>(function Select(props, ref) {
    const listId = useId();
    const isSelected = (option: SelectProps.Option) => props.selectedOption != null && (option.value ?? option.label) === (props.selectedOption.value ?? props.selectedOption.label);
    const state = useListbox({...props, multi: false, isSelected, onPick: option => fire(props.onChange, {selectedOption: option})}, ref);
    const selected = props.selectedOption;
    return <span className="ui-select">
        <Trigger state={state} props={props} listId={listId}>
            {selected ? <>{selected.iconSvg ? <span className="ui-icon" aria-hidden="true">{selected.iconSvg}</span> : selected.iconName && <Icon name={selected.iconName}/>}<span className="ui-select__label">{labelOf(selected)}</span>{props.triggerVariant === 'option' && selected.description && <span className="ui-listbox__description">{selected.description}</span>}</>
                : <span className="ui-select__placeholder">{props.placeholder ?? 'Choose an option'}</span>}
        </Trigger>
        {state.open && <Popup state={state} props={props} listId={listId} multi={false} isSelected={isSelected}/>}
    </span>;
});

export const Multiselect = forwardRef<SelectProps.Ref, MultiselectProps>(function Multiselect(props, ref) {
    const listId = useId();
    const key = (option: SelectProps.Option) => option.value ?? option.label;
    const isSelected = (option: SelectProps.Option) => props.selectedOptions.some(selected => key(selected) === key(option));
    const toggle = (option: SelectProps.Option) => fire(props.onChange, {selectedOptions: isSelected(option) ? props.selectedOptions.filter(selected => key(selected) !== key(option)) : [...props.selectedOptions, option]});
    const state = useListbox({...props, multi: true, isSelected, onPick: toggle}, ref);
    const shown = props.tokenLimit != null ? props.selectedOptions.slice(0, props.tokenLimit) : props.selectedOptions;
    return <span className="ui-select ui-multiselect">
        <Trigger state={state} props={props} listId={listId}>
            {props.selectedOptions.length ? <span className="ui-select__label">{props.selectedOptions.length <= 2 ? props.selectedOptions.map(option => labelOf(option)).join(', ') : `${props.selectedOptions.length} selected`}</span> : <span className="ui-select__placeholder">{props.placeholder ?? 'Choose options'}</span>}
        </Trigger>
        {state.open && <Popup state={state} props={props} listId={listId} multi isSelected={isSelected}/>}
        {!props.hideTokens && shown.length > 0 && <ul className="ui-tokens" aria-label="Selected">
            {shown.map(option => <li key={key(option)} className="ui-token">
                <span>{labelOf(option)}</span>
                <button type="button" className="ui-token__remove" disabled={props.disabled || props.readOnly} aria-label={props.deselectAriaLabel?.(option) ?? `Remove ${labelOf(option)}`} onClick={() => toggle(option)}><Icon name="close" size="small"/></button>
            </li>)}
            {props.selectedOptions.length > shown.length && <li className="ui-token ui-token--more">+{props.selectedOptions.length - shown.length}</li>}
        </ul>}
    </span>;
});
