import {useSyncExternalStore} from 'react';

// Media queries as state. Lives in the kit so Table can switch to cards on a phone.

/** The phone breakpoint, the same one tokens.css uses for 44px touch targets. */
export const PHONE_QUERY = '(max-width: 640px)';

const query = (media: string) => typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(media) : undefined;

/** Whether a media query matches now, re-rendering when that changes. */
export function useMedia(media: string): boolean {
    return useSyncExternalStore(
        notify => {
            const list = query(media);
            list?.addEventListener?.('change', notify);
            return () => list?.removeEventListener?.('change', notify);
        },
        () => query(media)?.matches ?? false,
        () => false
    );
}

export const usePhone = () => useMedia(PHONE_QUERY);
