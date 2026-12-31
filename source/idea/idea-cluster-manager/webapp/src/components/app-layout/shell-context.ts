import {createContext} from 'react';

/**
 * True under the app root, which shows the page messages (flashbarItems) once in its top-right
 * toast region. A layout rendered on its own (tests, an embedded host) shows them inline instead.
 */
export const PageMessagesContext = createContext(false);

/** What the layout tells the split panel a page hands it: open state, height and how to change them. */
export interface SplitPanelFrame {
    open: boolean
    /** undefined until someone resizes it: the panel then fits its content, up to 40% of the screen */
    size?: number
    onToggle: (open: boolean) => void
    onResize: (size: number) => void
}

export const SplitPanelContext = createContext<SplitPanelFrame | null>(null);
