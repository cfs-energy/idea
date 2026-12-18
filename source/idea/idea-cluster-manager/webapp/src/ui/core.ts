// Shared plumbing: Cloudscape-shaped {detail} events, class joining, popup anchoring, outside clicks.
import React, {useCallback, useEffect, useLayoutEffect, useState} from 'react';

export interface BaseCustomEvent<T> {
    detail: T;
    defaultPrevented: boolean;
    preventDefault(): void;
    stopPropagation(): void;
}
export type NonCancelableCustomEvent<T> = BaseCustomEvent<T>;
export type CancelableCustomEvent<T> = BaseCustomEvent<T>;
export type NonCancelableEventHandler<T = {}> = (event: NonCancelableCustomEvent<T>) => void;
export type CancelableEventHandler<T = {}> = (event: CancelableCustomEvent<T>) => void;

/** Calls a page handler the way Cloudscape did; returns true when the handler called preventDefault(). */
export function fire<T>(handler: ((event: BaseCustomEvent<T>) => void) | undefined, detail: T, native?: {preventDefault(): void; stopPropagation(): void}): boolean {
    if (!handler) return false;
    const event: BaseCustomEvent<T> = {
        detail,
        defaultPrevented: false,
        preventDefault() {
            event.defaultPrevented = true;
            native?.preventDefault();
        },
        stopPropagation() {
            native?.stopPropagation();
        }
    };
    handler(event);
    return event.defaultPrevented;
}

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

/** Cloudscape size names on the 4/8/12/16/20/24/32 scale. */
export const SPACE = {n: 0, xxxs: 2, xxs: 4, xs: 8, s: 12, m: 16, l: 20, xl: 24, xxl: 32} as const;
export type SpaceSize = keyof typeof SPACE;

export interface KeyDetail {
    key: string;
    keyCode: number;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    isComposing: boolean;
}
export const keyDetail = (event: React.KeyboardEvent): KeyDetail => ({
    key: event.key, keyCode: event.keyCode, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey,
    altKey: event.altKey, metaKey: event.metaKey, isComposing: event.nativeEvent.isComposing
});

/**
 * Fixed-position coordinates under (or above, when there is no room) an anchor, so a popup escapes
 * table and panel overflow. Follows scroll and resize while open.
 */
export function useAnchoredPosition(anchor: React.RefObject<HTMLElement | null>, open: boolean, align: 'start' | 'end' = 'start', popupHeight = 320,
    popup?: React.RefObject<HTMLElement | null>) {
    const [style, setStyle] = useState<React.CSSProperties>({position: 'fixed', visibility: 'hidden'});
    const place = useCallback(() => {
        const rect = anchor.current?.getBoundingClientRect();
        if (!rect) return;
        const below = window.innerHeight - rect.bottom;
        // the popup's own height once it has laid out (a menu with long descriptions runs past the guess)
        const needed = popup?.current?.scrollHeight || popupHeight;
        // opens upward when it does not fit below and there is more room above
        const up = needed + 16 > below && rect.top > below;
        const room = Math.max(160, (up ? rect.top : below) - 16);
        const width = Math.max(rect.width, 160);
        const left = align === 'end' ? Math.max(8, rect.right - width) : Math.min(rect.left, Math.max(8, window.innerWidth - width - 8));
        setStyle({
            position: 'fixed', left, minWidth: width, zIndex: 1000,
            maxHeight: room,
            // still taller than the room there is: the foot fades, so the items under it read as more to scroll to
            ...(popup?.current && needed > room ? {maskImage: 'linear-gradient(#000 calc(100% - 24px), transparent)'} : {}),
            ...(up ? {bottom: window.innerHeight - rect.top + 4} : {top: rect.bottom + 4})
        });
    }, [anchor, align, popupHeight, popup]);
    useLayoutEffect(() => {
        if (!open) return;
        place();
        // again after the popup has rendered, now that its real height is known
        const frame = popup ? requestAnimationFrame(place) : 0;
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener('resize', place);
            window.removeEventListener('scroll', place, true);
        };
    }, [open, place, popup]);
    return style;
}

/** Calls onOutside for a pointer press outside every given element. */
export function useOutsidePress(refs: React.RefObject<HTMLElement | null>[], onOutside: () => void, enabled: boolean) {
    useEffect(() => {
        if (!enabled) return;
        const listener = (event: PointerEvent | MouseEvent) => {
            if (refs.some(ref => ref.current?.contains(event.target as Node))) return;
            onOutside();
        };
        document.addEventListener('mousedown', listener);
        return () => document.removeEventListener('mousedown', listener);
    }, [refs, onOutside, enabled]);
}

/** Moves an index through enabled items, wrapping, for arrow-key lists. */
export function step(current: number, delta: number, count: number, disabled: (index: number) => boolean = () => false): number {
    if (count === 0) return -1;
    let index = current;
    for (let tries = 0; tries < count; tries++) {
        index = (index + delta + count) % count;
        if (!disabled(index)) return index;
    }
    return current;
}

/** Index of the first enabled item whose text starts with the typed character, after the current one. */
export function typeahead(char: string, current: number, labels: string[], disabled: (index: number) => boolean = () => false): number {
    const needle = char.toLowerCase();
    for (let offset = 1; offset <= labels.length; offset++) {
        const index = (current + offset) % labels.length;
        if (!disabled(index) && labels[index].toLowerCase().startsWith(needle)) return index;
    }
    return current;
}

/** A sideways-scrolling strip (tabs, a segmented switch): which edges have more behind them, for the fade,
 *  and the selected item (`selector`) kept in sight past that fade whenever `selected` changes. */
export function useScrollStrip(box: React.RefObject<HTMLElement | null>, selector: string, selected: unknown, count: number) {
    const [more, setMore] = useState({start: false, end: false});
    useLayoutEffect(() => {
        const element = box.current;
        if (!element || typeof ResizeObserver === 'undefined') return;
        const measure = () => setMore(previous => {
            const start = element.scrollLeft > 1, end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
            return previous.start === start && previous.end === end ? previous : {start, end};
        });
        // the items too: a label that grows (web fonts landing, a count arriving) widens the strip, not its box
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        Array.from(element.children).forEach(child => observer.observe(child));
        element.addEventListener('scroll', measure, {passive: true});
        measure();
        return () => {
            observer.disconnect();
            element.removeEventListener('scroll', measure);
        };
    }, [box, count]);
    useLayoutEffect(() => {
        const element = box.current, item = element?.querySelector<HTMLElement>(selector);
        if (!element || !item || element.scrollWidth <= element.clientWidth) return;
        const edge = 48; // clear of the fade
        const left = item.offsetLeft - edge < element.scrollLeft ? Math.max(0, item.offsetLeft - edge)
            : item.offsetLeft + item.offsetWidth + edge > element.scrollLeft + element.clientWidth ? item.offsetLeft + item.offsetWidth + edge - element.clientWidth : null;
        if (left != null) element.scrollTo?.({left});
    }, [box, selector, selected, count]);
    return more;
}
