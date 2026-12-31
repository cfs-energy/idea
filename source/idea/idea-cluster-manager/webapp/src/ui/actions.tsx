import React, {createContext, forwardRef, ReactNode, useCallback, useContext, useEffect, useId, useImperativeHandle, useRef, useState} from 'react';
import {CancelableEventHandler, cx, fire, NonCancelableEventHandler, step, typeahead, useAnchoredPosition, useOutsidePress} from './core';
import {Icon, IconName} from './icons';

export declare namespace ButtonProps {
    type Variant = 'normal' | 'primary' | 'accent' | 'danger' | 'link' | 'icon' | 'inline-icon' | 'inline-link';
    interface Ref {focus(): void}
    interface ClickDetail {button: number; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean}
}
export interface ButtonProps {
    variant?: ButtonProps.Variant;
    onClick?: CancelableEventHandler<ButtonProps.ClickDetail>;
    disabled?: boolean;
    /** keeps the button focusable and says why it is disabled */
    disabledReason?: string;
    loading?: boolean;
    loadingText?: string;
    iconName?: IconName;
    iconSvg?: ReactNode;
    iconAlign?: 'left' | 'right';
    ariaLabel?: string;
    ariaExpanded?: boolean;
    ariaControls?: string;
    href?: string;
    target?: string;
    download?: boolean | string;
    formAction?: 'submit' | 'none';
    fullWidth?: boolean;
    className?: string;
    id?: string;
    'data-testid'?: string;
    children?: ReactNode;
}

/** A verb that destroys or takes something away: the confirm button of such an action is the danger button. */
export const DESTRUCTIVE_LABEL = /^(Delete|Remove|Terminate|Force|Reset|Disable|Revoke|Discard|Overwrite|Replace|Purge|Erase|Wipe|Destroy|Deregister|Uninstall|Cancel job|Stop all)\b/i;
/** Set by Modal around its footer: there a primary whose label is a destructive verb turns into the danger button,
 *  so every confirm in the app is red for "Delete…", "Revoke…", "Terminate…" without each page asking. */
export const ModalFooterContext = createContext(false);

export const Button = forwardRef<ButtonProps.Ref, ButtonProps>(function Button(props, ref) {
    const {variant = 'normal', onClick, disabled, disabledReason, loading, loadingText, iconName, iconSvg, iconAlign = 'left', ariaLabel, ariaExpanded, ariaControls,
        href, target, download, formAction = 'none', fullWidth, className, id, children} = props;
    const element = useRef<HTMLButtonElement & HTMLAnchorElement>(null);
    useImperativeHandle(ref, () => ({focus: () => element.current?.focus()}));
    const reasonId = useId();
    const inert = disabled || loading;
    const icon = loading ? <Icon name="spinner"/> : iconSvg ? <span className="ui-icon" aria-hidden="true">{iconSvg}</span> : iconName ? <Icon name={iconName}/> : null;
    const content = <>
        {iconAlign === 'left' && icon}
        {children != null && <span className="ui-btn__label">{loading && loadingText ? loadingText : children}</span>}
        {iconAlign === 'right' && icon}
        {/* hidden from the button's name; aria-describedby still reads it */}
        {disabledReason && disabled && <span id={reasonId} aria-hidden="true" className="ui-btn__reason">{disabledReason}</span>}
    </>;
    const danger = useContext(ModalFooterContext) && variant === 'primary' && typeof children === 'string' && DESTRUCTIVE_LABEL.test(children.trim());
    const classes = cx('ui-btn', `ui-btn--${danger ? 'danger' : variant}`, fullWidth && 'ui-btn--full', !children && 'ui-btn--icon-only', className);
    const handle = (event: React.MouseEvent) => {
        if (inert) {
            event.preventDefault();
            return;
        }
        fire(onClick, {button: event.button, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey}, event);
    };
    const shared = {
        ref: element, id, className: classes, onClick: handle, 'aria-label': ariaLabel, 'aria-expanded': ariaExpanded, 'aria-controls': ariaControls,
        'aria-busy': loading || undefined, 'data-testid': props['data-testid'],
        'aria-describedby': disabledReason && disabled ? reasonId : undefined
    };
    if (href && !inert) {
        return <a {...shared} href={href} target={target} rel={target === '_blank' ? 'noopener noreferrer' : undefined} download={download}>{content}</a>;
    }
    // A disabled reason needs focus to be read, so that button stays focusable and ignores clicks.
    const keepFocus = !!disabledReason && !!disabled;
    // the reason opens under the button and slides left as far as it must to stay on screen
    const placeReason = keepFocus ? (event: React.SyntheticEvent<HTMLElement>) => {
        const tip = event.currentTarget.querySelector<HTMLElement>('.ui-btn__reason');
        if (!tip) return;
        // the reason takes no space until it shows, so lay it out for the moment it is measured
        tip.style.left = '0px';
        tip.style.display = 'block';
        const overflow = tip.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
        tip.style.display = '';
        if (overflow > 0) tip.style.left = `${-overflow}px`;
    } : undefined;
    return <button {...shared} onPointerEnter={placeReason} onFocus={placeReason} type={formAction === 'submit' ? 'submit' : 'button'} disabled={inert && !keepFocus} aria-disabled={keepFocus || undefined}>{content}</button>;
});

export interface LinkProps {
    href?: string;
    external?: boolean;
    externalIconAriaLabel?: string;
    target?: string;
    variant?: 'primary' | 'secondary' | 'info' | 'awsui-value-large';
    fontSize?: 'body-s' | 'body-m' | 'heading-xs' | 'heading-s' | 'heading-m' | 'inherit';
    color?: 'normal' | 'inverted';
    ariaLabel?: string;
    onFollow?: CancelableEventHandler<{href?: string; external?: boolean; target?: string}>;
    className?: string;
    id?: string;
    children?: ReactNode;
}

export function Link({href, external, externalIconAriaLabel, target, variant = 'secondary', fontSize, ariaLabel, onFollow, className, id, children}: LinkProps) {
    const classes = cx('ui-link', `ui-link--${variant}`, fontSize && `ui-fs--${fontSize}`, className);
    const newTab = external ? '_blank' : target;
    const follow = (event: React.MouseEvent | React.KeyboardEvent) => {
        // modified clicks open a new tab the browser's way
        if ('button' in event && (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0)) return;
        fire(onFollow, {href, external, target: newTab}, event);
    };
    const extra = external && <><Icon name="external" size="small"/><span className="ui-sr-only">{externalIconAriaLabel ?? '(opens in a new tab)'}</span></>;
    if (href == null) {
        return <button type="button" id={id} className={cx(classes, 'ui-link--button')} aria-label={ariaLabel} onClick={follow}>{children}{extra}</button>;
    }
    return <a id={id} className={classes} href={href} target={newTab} rel={newTab === '_blank' ? 'noopener noreferrer' : undefined} aria-label={ariaLabel} onClick={follow}>{children}{extra}</a>;
}

export declare namespace ButtonDropdownProps {
    interface Item {
        id: string;
        text: string;
        disabled?: boolean;
        disabledReason?: string;
        description?: string;
        secondaryText?: string;
        href?: string;
        external?: boolean;
        externalIconAriaLabel?: string;
        iconName?: IconName;
        checked?: boolean;
        itemType?: 'action' | 'checkbox';
    }
    interface ItemGroup {
        id?: string;
        text: string;
        disabled?: boolean;
        items: ReadonlyArray<Item | ItemGroup>;
    }
    type ItemOrGroup = Item | ItemGroup;
    type Items = ReadonlyArray<ItemOrGroup>;
    interface ItemClickDetails {id: string; href?: string; external?: boolean; checked?: boolean}
}
export interface ButtonDropdownProps {
    items: ButtonDropdownProps.Items;
    onItemClick?: CancelableEventHandler<ButtonDropdownProps.ItemClickDetails>;
    onItemFollow?: CancelableEventHandler<ButtonDropdownProps.ItemClickDetails>;
    variant?: 'normal' | 'primary' | 'icon' | 'inline-icon';
    /** the trigger's icon: replaces the three dots of an icon variant, leads the label otherwise */
    iconName?: IconName;
    disabled?: boolean;
    loading?: boolean;
    ariaLabel?: string;
    expandableGroups?: boolean;
    children?: ReactNode;
}

// One row of the open menu: an item, or (with expandableGroups) a group's toggle row.
type Entry = {kind: 'item'; item: ButtonDropdownProps.Item; group?: string; groupKey?: string; disabled: boolean}
    | {kind: 'group'; key: string; text: string; disabled: boolean; expanded: boolean};
const groupKey = (group: ButtonDropdownProps.ItemGroup) => group.id ?? group.text;
function entries(items: ButtonDropdownProps.Items, expandable: boolean, expanded: ReadonlySet<string>, group?: string, owner?: string, groupDisabled = false): Entry[] {
    return items.flatMap((entry): Entry[] => {
        if (!('items' in entry)) return [{kind: 'item', item: entry, group, groupKey: owner, disabled: groupDisabled || !!entry.disabled}];
        const disabled = groupDisabled || !!entry.disabled;
        // groups expand in place, one level, like Cloudscape's expandableGroups on a narrow screen
        if (expandable && owner == null) {
            const key = groupKey(entry);
            const open = expanded.has(key) && !disabled;
            return [{kind: 'group', key, text: entry.text, disabled, expanded: open}, ...(open ? entries(entry.items, expandable, expanded, undefined, key, disabled) : [])];
        }
        return entries(entry.items, expandable, expanded, entry.text, owner, disabled);
    });
}
const entryText = (entry: Entry) => entry.kind === 'group' ? entry.text : entry.item.text;

// Menu button (WAI-ARIA APG): arrows, Home/End, type to jump, Enter/Space choose, Escape and Tab close.
// Disabled items stay in the arrow order (aria-disabled), so their reason is read out.
export function ButtonDropdown({items, onItemClick, onItemFollow, variant = 'normal', iconName, disabled, loading, ariaLabel, expandableGroups = false, children}: ButtonDropdownProps) {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLUListElement>(null);
    const menuId = useId();
    const flat = entries(items, expandableGroups, expanded);
    const style = useAnchoredPosition(trigger, open, 'end', 320, menu);
    const close = useCallback((refocus = true) => {
        setOpen(false);
        setExpanded(new Set());
        if (refocus) trigger.current?.focus();
    }, []);
    useOutsidePress([trigger, menu], useCallback(() => close(false), [close]), open);
    useEffect(() => {
        if (open) menu.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.focus();
    }, [open, active, flat.length]);
    const openAt = (index: number) => {
        setOpen(true);
        setActive(index < 0 ? 0 : index);
    };
    const toggleGroup = (key: string, show: boolean) => setExpanded(previous => {
        const next = new Set(previous);
        if (show) next.add(key); else next.delete(key);
        return next;
    });
    const choose = (entry: Entry, event: React.SyntheticEvent) => {
        if (entry.disabled) return;
        if (entry.kind === 'group') return toggleGroup(entry.key, !entry.expanded);
        const detail = {id: entry.item.id, href: entry.item.href, external: entry.item.external, ...(entry.item.itemType === 'checkbox' ? {checked: !entry.item.checked} : {})};
        const prevented = fire(onItemClick, detail, event);
        if (entry.item.href && !prevented) fire(onItemFollow, detail);
        if (entry.item.href && prevented) event.preventDefault();
        close();
    };
    const onMenuKey = (event: React.KeyboardEvent) => {
        const current = flat[active];
        if (event.key === 'ArrowDown') setActive(step(active, 1, flat.length));
        else if (event.key === 'ArrowUp') setActive(step(active, -1, flat.length));
        else if (event.key === 'Home') setActive(0);
        else if (event.key === 'End') setActive(flat.length - 1);
        else if (event.key === 'ArrowRight' && current?.kind === 'group' && !current.disabled) toggleGroup(current.key, true);
        else if (event.key === 'ArrowLeft' && current?.kind === 'group') toggleGroup(current.key, false);
        else if (event.key === 'ArrowLeft' && current?.kind === 'item' && current.groupKey) {
            const owner = current.groupKey;
            setActive(flat.findIndex(entry => entry.kind === 'group' && entry.key === owner));
            toggleGroup(owner, false);
        }
        else if (event.key === 'Escape') close();
        else if (event.key === 'Tab') { setOpen(false); setExpanded(new Set()); return; }
        else if (event.key.length === 1 && /\S/.test(event.key)) setActive(typeahead(event.key, active, flat.map(entryText)));
        else return;
        event.preventDefault();
    };
    let group: string | undefined;
    const iconOnly = variant === 'icon' || variant === 'inline-icon';
    return <span className="ui-dropdown">
        <button ref={trigger} type="button" className={cx('ui-btn', `ui-btn--${variant === 'inline-icon' ? 'inline-icon' : variant}`, iconOnly && 'ui-btn--icon-only')}
            aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} aria-label={ariaLabel} disabled={disabled || loading}
            onClick={() => open ? close(false) : openAt(-1)}
            onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    openAt(event.key === 'ArrowUp' ? flat.length - 1 : -1);
                }
            }}>
            {loading && <Icon name="spinner"/>}
            {iconOnly ? <Icon name={iconName ?? 'more'}/> : <>{iconName && !loading && <Icon name={iconName}/>}<span className="ui-btn__label">{children}</span><Icon name="angle-down"/></>}
        </button>
        {open && <ul ref={menu} id={menuId} role="menu" className="ui-menu" style={style} aria-label={ariaLabel ?? (typeof children === 'string' ? children : undefined)} onKeyDown={onMenuKey}>
            {flat.map((entry, index) => {
                const onKeyDown = (event: React.KeyboardEvent) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        choose(entry, event);
                    }
                };
                const base = {
                    'data-index': index, tabIndex: index === active ? 0 : -1, 'aria-disabled': entry.disabled || undefined,
                    onMouseEnter: () => setActive(index)
                };
                if (entry.kind === 'group') {
                    return <li key={`group-${entry.key}`} role="none">
                        <div {...base} role="menuitem" aria-expanded={entry.expanded} className={cx('ui-menu__item', 'ui-menu__item--group', entry.disabled && 'ui-menu__item--disabled')}
                            onClick={event => choose(entry, event)} onKeyDown={onKeyDown}>
                            <span className="ui-menu__text">{entry.text}</span>
                            <Icon name={entry.expanded ? 'angle-down' : 'angle-right'}/>
                        </div>
                    </li>;
                }
                const heading = entry.group !== group ? (group = entry.group) : undefined;
                const {item} = entry;
                const role = item.itemType === 'checkbox' ? 'menuitemcheckbox' : 'menuitem';
                const body = <>
                    {item.itemType === 'checkbox' ? <span className="ui-menu__check">{item.checked && <Icon name="check"/>}</span> : item.iconName && <Icon name={item.iconName}/>}
                    <span className="ui-menu__text"><span id={`${menuId}-${index}`}>{item.text}</span>
                        {item.description && <span id={`${menuId}-${index}d`} className="ui-menu__description">{item.description}</span>}
                        {entry.disabled && item.disabledReason && <span id={`${menuId}-${index}r`} className="ui-menu__description">{item.disabledReason}</span>}</span>
                    {item.secondaryText && <span className="ui-menu__secondary mono">{item.secondaryText}</span>}
                    {item.external && <><Icon name="external" size="small"/><span className="ui-sr-only">{item.externalIconAriaLabel ?? '(opens in a new tab)'}</span></>}
                </>;
                // the name is the item's text; its description and disabled reason are read after it
                const described = [item.description && `${menuId}-${index}d`, entry.disabled && item.disabledReason && `${menuId}-${index}r`].filter(Boolean).join(' ');
                const common = {
                    ...base, role, 'aria-checked': item.itemType === 'checkbox' ? !!item.checked : undefined,
                    'aria-labelledby': `${menuId}-${index}`, 'aria-describedby': described || undefined,
                    className: cx('ui-menu__item', entry.groupKey && 'ui-menu__item--nested', entry.disabled && 'ui-menu__item--disabled')
                };
                return <React.Fragment key={item.id}>
                    {heading && <li role="presentation" className="ui-menu__group">{heading}</li>}
                    <li role="none">
                        {item.href && !entry.disabled
                            ? <a {...common} href={item.href} target={item.external ? '_blank' : undefined} rel={item.external ? 'noopener noreferrer' : undefined} onClick={event => choose(entry, event)}>{body}</a>
                            : <div {...common} onClick={event => choose(entry, event)} onKeyDown={onKeyDown}>{body}</div>}
                    </li>
                </React.Fragment>;
            })}
        </ul>}
    </span>;
}

export interface CopyToClipboardProps {
    textToCopy: string;
    variant?: 'button' | 'icon' | 'inline';
    copyButtonText?: string;
    copyButtonAriaLabel?: string;
    copySuccessText: string;
    copyErrorText: string;
    textToDisplay?: string;
}

export function CopyToClipboard({textToCopy, variant = 'button', copyButtonText = 'Copy', copyButtonAriaLabel, copySuccessText, copyErrorText, textToDisplay}: CopyToClipboardProps) {
    const [status, setStatus] = useState<'success' | 'error' | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    const copy = () => {
        const done = (result: 'success' | 'error') => {
            setStatus(result);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setStatus(null), 2500);
        };
        if (!navigator.clipboard) return done('error');
        navigator.clipboard.writeText(textToCopy).then(() => done('success'), () => done('error'));
    };
    const label = copyButtonAriaLabel ?? copyButtonText;
    return <span className={cx('ui-copy', `ui-copy--${variant}`)}>
        {variant === 'inline' && <span className="ui-copy__text mono">{textToDisplay ?? textToCopy}</span>}
        {variant === 'button'
            ? <Button iconName="copy" onClick={copy} ariaLabel={copyButtonAriaLabel}>{copyButtonText}</Button>
            : <Button variant="inline-icon" iconName="copy" onClick={copy} ariaLabel={label}/>}
        <span role="status" className={cx('ui-copy__status', status && `ui-copy__status--${status}`)}>{status === 'success' ? copySuccessText : status === 'error' ? copyErrorText : ''}</span>
    </span>;
}

export type {NonCancelableEventHandler};
