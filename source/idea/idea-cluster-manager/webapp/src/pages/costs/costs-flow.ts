import {useLayoutEffect, useState} from 'react';

/**
 * Two-column masonry for the overview panels without moving them in the DOM: each panel spans grid rows of
 * 4px by its measured height, and auto-placement drops it into the shorter column. The reading order (and the
 * phone order, where this is off) stays the DOM order, and a short panel never leaves a hole beside a tall one.
 */
export function useFlow<T extends HTMLElement>(enabled: boolean) {
    // a callback ref: the overview mounts after its data loads, and the layout must start then
    const [grid, setGrid] = useState<T | null>(null);
    useLayoutEffect(() => {
        if (!grid) return;
        const items = () => [...grid.children] as HTMLElement[];
        if (!enabled || typeof ResizeObserver === 'undefined') return;
        const place = () => {
            grid.dataset.flow = '';
            const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
            for (const item of items()) {
                const height = item.getBoundingClientRect().height;
                item.style.gridRowEnd = height ? `span ${Math.ceil((height + gap) / 4)}` : '';
            }
        };
        const sizes = new ResizeObserver(place);
        const watch = () => {sizes.disconnect(); items().forEach(item => sizes.observe(item)); place();};
        const children = new MutationObserver(watch);
        children.observe(grid, {childList: true});
        watch();
        return () => {sizes.disconnect(); children.disconnect(); items().forEach(item => {item.style.gridRowEnd = '';}); delete grid.dataset.flow;};
    }, [enabled, grid]);
    return setGrid;
}
