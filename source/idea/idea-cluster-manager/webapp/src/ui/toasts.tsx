// Messages in the Flashbar shape, shown inline (Flashbar) or top-right (Toasts). `toast` replaces
// react-toastify's toast.info/warn for the callers that posted outside React state.
import React, {ReactNode, useEffect, useRef, useSyncExternalStore} from 'react';
import {cx, fire, NonCancelableEventHandler} from './core';
import {Icon, IconName} from './icons';
import {Button} from './actions';

export declare namespace FlashbarProps {
    type Type = 'success' | 'error' | 'warning' | 'info' | 'in-progress';
    interface MessageDefinition {
        id?: string;
        type?: Type;
        loading?: boolean;
        header?: ReactNode;
        content?: ReactNode;
        dismissible?: boolean;
        dismissLabel?: string;
        onDismiss?: NonCancelableEventHandler;
        action?: ReactNode;
        buttonText?: string;
        onButtonClick?: NonCancelableEventHandler;
        statusIconAriaLabel?: string;
        ariaRole?: 'alert' | 'status';
    }
}

const ICON: Record<FlashbarProps.Type, IconName> = {success: 'status-positive', error: 'status-negative', warning: 'status-warning', info: 'status-info', 'in-progress': 'status-in-progress'};

function Message({item}: {item: FlashbarProps.MessageDefinition}) {
    const type = item.type ?? 'info';
    return <div className={cx('ui-toast', `ui-toast--${type}`)} role={item.ariaRole ?? (type === 'error' ? 'alert' : 'status')}>
        <span className="ui-toast__icon">{item.loading ? <Icon name="spinner" ariaLabel={item.statusIconAriaLabel ?? 'In progress'}/> : <Icon name={ICON[type]} ariaLabel={item.statusIconAriaLabel ?? type}/>}</span>
        <div className="ui-toast__body">
            {item.header && <div className="ui-toast__header">{item.header}</div>}
            {item.content && <div className="ui-toast__content">{item.content}</div>}
        </div>
        {(item.action || item.buttonText) && <div className="ui-toast__action">{item.action ?? <Button onClick={() => fire(item.onButtonClick, {})}>{item.buttonText}</Button>}</div>}
        {item.dismissible && <Button variant="icon" iconName="close" ariaLabel={item.dismissLabel ?? 'Dismiss'} onClick={() => fire(item.onDismiss, {})}/>}
    </div>;
}

export interface FlashbarProps {
    items: ReadonlyArray<FlashbarProps.MessageDefinition>;
}

/** Inline message stack (list views, sign-in pages). */
export const Flashbar = ({items}: FlashbarProps) => items.length === 0 ? null
    : <div className="ui-flashbar">{items.map((item, index) => <Message key={item.id ?? index} item={item}/>)}</div>;

// --- imperative toasts ------------------------------------------------------------------------
type Queued = FlashbarProps.MessageDefinition & {id: string; autoClose: number | false};
let queued: Queued[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(listener => listener());
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export interface ToastOptions {
    /** same option names as react-toastify; a repeated toastId replaces the shown one */
    toastId?: string;
    /** milliseconds, or false to stay until dismissed; errors and warnings default to false */
    autoClose?: number | false;
    header?: ReactNode;
    /** Optional action element rendered at the end of the toast (for example Undo or Empty now). */
    action?: ReactNode;
    /** Optional single button label rendered when action is not supplied. */
    buttonText?: string;
    /** Click handler paired with buttonText. */
    onButtonClick?: () => void;
}

function show(type: FlashbarProps.Type, content: ReactNode, options: ToastOptions = {}): string {
    const id = options.toastId ?? `toast-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const autoClose = options.autoClose ?? (type === "error" || type === "warning" ? false : 5000);
    const item: Queued = {
        id,
        type,
        content,
        header: options.header,
        action: options.action,
        buttonText: options.buttonText,
        onButtonClick: options.onButtonClick ? () => options.onButtonClick?.() : undefined,
        dismissible: true,
        autoClose,
        onDismiss: () => toast.dismiss(id)
    };
    queued = [...queued.filter(entry => entry.id !== id), item];
    emit();
    return id;
}

export const toast = {
    info: (content: ReactNode, options?: ToastOptions) => show('info', content, options),
    success: (content: ReactNode, options?: ToastOptions) => show('success', content, options),
    warn: (content: ReactNode, options?: ToastOptions) => show('warning', content, options),
    warning: (content: ReactNode, options?: ToastOptions) => show('warning', content, options),
    error: (content: ReactNode, options?: ToastOptions) => show('error', content, options),
    dismiss(id?: string) {
        queued = id == null ? [] : queued.filter(entry => entry.id !== id);
        const ids = id == null ? [...timers.keys()] : [id];
        ids.forEach(key => {
            clearTimeout(timers.get(key));
            timers.delete(key);
        });
        emit();
    },
    isActive: (id: string) => queued.some(entry => entry.id === id)
};

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

function useAutoClose(items: Queued[], paused: boolean) {
    useEffect(() => {
        if (paused) {
            timers.forEach(clearTimeout);
            timers.clear();
            return;
        }
        for (const item of items) {
            if (item.autoClose === false || timers.has(item.id)) continue;
            timers.set(item.id, setTimeout(() => toast.dismiss(item.id), item.autoClose));
        }
    }, [items, paused]);
}

/**
 * The top-right region: page messages (the old Flashbar items, cleared by the shell on page change)
 * followed by imperative toasts. Hovering or focusing it pauses auto-close (WCAG 2.2.1).
 */
export function Toasts({items = []}: {items?: ReadonlyArray<FlashbarProps.MessageDefinition>}) {
    const posted = useSyncExternalStore(subscribe, () => queued, () => queued);
    const [paused, setPaused] = React.useState(false);
    const region = useRef<HTMLDivElement>(null);
    useAutoClose(posted, paused);
    const all = [...items, ...posted];
    return <div ref={region} className="ui-toasts" role="region" aria-label="Notifications" aria-live="polite"
        onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(region.current?.contains(document.activeElement) ?? false)}
        onFocus={() => setPaused(true)} onBlur={event => !region.current?.contains(event.relatedTarget as Node) && setPaused(false)}
        onKeyDown={event => {
            // Escape dismisses the message holding focus
            if (event.key !== 'Escape') return;
            const index = [...(region.current?.querySelectorAll('.ui-toast') ?? [])].findIndex(node => node.contains(event.target as Node));
            const item = all[index];
            if (item?.dismissible) fire(item.onDismiss, {});
        }}>
        {all.map((item, index) => <Message key={item.id ?? `item-${index}`} item={item}/>)}
    </div>;
}
