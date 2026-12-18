import React, {cloneElement, isValidElement, ReactElement, ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {cx, fire, NonCancelableEventHandler, useOutsidePress} from './core';
import {Button, ButtonProps, Link, ModalFooterContext} from './actions';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(node => !node.closest('[inert]') && node.getAttribute('aria-hidden') !== 'true');

export declare namespace ModalProps {
    type Size = 'small' | 'medium' | 'large' | 'max';
    interface DismissDetail {reason: 'closeButton' | 'overlay' | 'keyboard'}
}
export interface ModalProps {
    visible: boolean;
    onDismiss?: NonCancelableEventHandler<ModalProps.DismissDetail>;
    header?: ReactNode;
    footer?: ReactNode;
    size?: ModalProps.Size;
    closeAriaLabel?: string;
    disableContentPaddings?: boolean;
    /** a class on the dialog box, for a page's own layout inside it */
    className?: string;
    children?: ReactNode;
}

/** Dialog in a portal: focus moves in, Tab cycles inside, Escape and the overlay dismiss, focus returns. */
export function Modal({visible, onDismiss, header, footer, size = 'medium', closeAriaLabel = 'Close', disableContentPaddings, className, children}: ModalProps) {
    const dialog = useRef<HTMLDivElement>(null);
    const titleId = useId();
    const opener = useRef<Element | null>(null);
    useLayoutEffect(() => {
        if (!visible) return;
        opener.current = document.activeElement;
        const root = dialog.current!;
        (focusables(root.querySelector('.ui-modal__body') ?? root)[0] ?? root).focus();
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = overflow;
            (opener.current as HTMLElement | null)?.focus?.();
        };
    }, [visible]);
    if (!visible) return null;
    const onKeyDown = (event: React.KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            fire(onDismiss, {reason: 'keyboard'});
        } else if (event.key === 'Tab') {
            const items = focusables(dialog.current!);
            if (items.length === 0) return event.preventDefault();
            const first = items[0], last = items[items.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }
    };
    return createPortal(<div className="ui-modal-overlay" onMouseDown={event => event.target === event.currentTarget && fire(onDismiss, {reason: 'overlay'})}>
        <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={header ? titleId : undefined} tabIndex={-1}
            className={cx('ui-modal', `ui-modal--${size}`, className)} onKeyDown={onKeyDown}>
            <div className="ui-modal__header">
                <h2 id={titleId} className="ui-modal__title">{header}</h2>
                <Button variant="icon" iconName="close" ariaLabel={closeAriaLabel} onClick={() => fire(onDismiss, {reason: 'closeButton'})}/>
            </div>
            <div className={cx('ui-modal__body', disableContentPaddings && 'ui-modal__body--flush')}>{children}</div>
            {footer && <div className="ui-modal__footer"><ModalFooterContext.Provider value={true}>{footer}</ModalFooterContext.Provider></div>}
        </div>
    </div>, document.body);
}

export interface PopoverProps {
    content?: ReactNode;
    header?: ReactNode;
    triggerType?: 'text' | 'text-inline' | 'custom';
    dismissButton?: boolean;
    dismissAriaLabel?: string;
    position?: 'top' | 'right' | 'bottom' | 'left';
    size?: 'small' | 'medium' | 'large';
    fixedWidth?: boolean;
    renderWithPortal?: boolean;
    children?: ReactNode;
}

/** Click (or Enter/Space) toggles a small non-modal dialog by the trigger; Escape and outside clicks close it. */
export function Popover({content, header, triggerType = 'text', dismissButton = true, dismissAriaLabel = 'Close', position = 'right', size = 'medium', children}: PopoverProps) {
    const [open, setOpen] = useState(false);
    const anchor = useRef<HTMLSpanElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const panelId = useId();
    const [style, setStyle] = useState<React.CSSProperties>({});
    const close = useCallback((refocus: boolean) => {
        setOpen(false);
        if (refocus) (anchor.current?.querySelector<HTMLElement>(FOCUSABLE) ?? anchor.current)?.focus();
    }, []);
    useOutsidePress([anchor, panel], useCallback(() => close(false), [close]), open);
    useLayoutEffect(() => {
        if (!open || !anchor.current) return;
        const rect = anchor.current.getBoundingClientRect();
        const width = size === 'small' ? 240 : size === 'large' ? 480 : 320;
        const left = Math.max(8, Math.min(window.innerWidth - width - 8, position === 'left' ? rect.left - width - 8 : position === 'right' ? rect.right + 8 : rect.left + rect.width / 2 - width / 2));
        const vertical = position === 'top' ? {bottom: window.innerHeight - rect.top + 8} : position === 'bottom' ? {top: rect.bottom + 8} : {top: Math.max(8, rect.top - 8)};
        setStyle({position: 'fixed', width: Math.min(width, window.innerWidth - 16), left, zIndex: 1100, ...vertical});
        panel.current?.focus();
    }, [open, position, size]);
    useEffect(() => {
        if (!open) return;
        const onScroll = () => close(false);
        window.addEventListener('scroll', onScroll, true);
        return () => window.removeEventListener('scroll', onScroll, true);
    }, [open, close]);
    const toggle = () => setOpen(value => !value);
    // A custom trigger that is already a button or link keeps its own role; anything else
    // (status text, a badge) is wrapped in a button so the popover opens from the keyboard too.
    const ownTrigger = isValidElement(children) && [Button, Link, 'button', 'a'].includes(children.type as never);
    const trigger = triggerType === 'custom'
        ? ownTrigger
            ? <span ref={anchor} className="ui-popover__anchor" onClick={toggle}>{children.type === Button
                ? cloneElement(children as ReactElement<ButtonProps>, {ariaExpanded: open, ariaControls: open ? panelId : undefined})
                : children}</span>
            : <span ref={anchor} className="ui-popover__anchor"><button type="button" className="ui-popover__trigger ui-popover__trigger--custom"
                aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle}>{children}</button></span>
        : <span ref={anchor} className="ui-popover__anchor"><button type="button" className={cx('ui-popover__trigger', triggerType === 'text-inline' && 'ui-popover__trigger--inline')}
            aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle}>{children}</button></span>;
    return <>
        {trigger}
        {open && <div ref={panel} id={panelId} role="dialog" aria-label={typeof header === 'string' ? header : undefined} tabIndex={-1} className={cx('ui-popup', 'ui-popover', `ui-popover--${size}`)} style={style}
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    close(true);
                }
            }}>
            {(header || dismissButton) && <div className="ui-popover__header">
                <div className="ui-popover__title">{header}</div>
                {dismissButton && <Button variant="inline-icon" iconName="close" ariaLabel={dismissAriaLabel} onClick={() => close(true)}/>}
            </div>}
            <div className="ui-popover__content">{content}</div>
        </div>}
    </>;
}
