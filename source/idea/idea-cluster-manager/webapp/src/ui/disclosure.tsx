import React, {ReactNode, useId, useLayoutEffect, useRef, useState} from 'react';
import {cx, fire, NonCancelableEventHandler, step, useScrollStrip} from './core';
import {Icon} from './icons';

export declare namespace TabsProps {
    interface Tab {id: string; label: ReactNode; content?: ReactNode; disabled?: boolean}
    interface ChangeDetail {activeTabId: string}
}
export interface TabsProps {
    tabs: ReadonlyArray<TabsProps.Tab>;
    activeTabId?: string;
    onChange?: NonCancelableEventHandler<TabsProps.ChangeDetail>;
    variant?: 'default' | 'container' | 'stacked';
    ariaLabel?: string;
    disableContentPaddings?: boolean;
}

/** WAI-ARIA tabs with automatic activation: arrows move and select, Home/End jump. Controlled when activeTabId is set. */
export function Tabs({tabs, activeTabId, onChange, variant = 'default', ariaLabel, disableContentPaddings}: TabsProps) {
    const [own, setOwn] = useState(tabs.find(tab => !tab.disabled)?.id);
    const active = activeTabId ?? own;
    const base = useId();
    const list = useRef<HTMLDivElement>(null);
    // a strip wider than its box fades at the edge that has more tabs behind it; the selected tab stays in sight
    const more = useScrollStrip(list, '[aria-selected="true"]', active, tabs.length);
    const select = (index: number, focus: boolean) => {
        const tab = tabs[index];
        if (!tab || tab.disabled) return;
        if (activeTabId == null) setOwn(tab.id);
        if (tab.id !== active) fire(onChange, {activeTabId: tab.id});
        if (focus) list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
    };
    const current = tabs.findIndex(tab => tab.id === active);
    const disabled = (index: number) => !!tabs[index].disabled;
    const onKeyDown = (event: React.KeyboardEvent) => {
        const moves: Record<string, number> = {
            ArrowRight: step(current, 1, tabs.length, disabled), ArrowLeft: step(current, -1, tabs.length, disabled),
            Home: step(-1, 1, tabs.length, disabled), End: step(tabs.length, -1, tabs.length, disabled)
        };
        if (!(event.key in moves)) return;
        event.preventDefault();
        select(moves[event.key], true);
    };
    const panel = tabs[current];
    return <div className={cx('ui-tabs', `ui-tabs--${variant}`)}>
        <div ref={list} role="tablist" aria-label={ariaLabel} className={cx('ui-tabs__list', more.start && 'ui-tabs__list--more-start', more.end && 'ui-tabs__list--more-end')} onKeyDown={onKeyDown}>
            {tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" id={`${base}-tab-${tab.id}`} aria-controls={`${base}-panel-${tab.id}`}
                aria-selected={tab.id === active} tabIndex={tab.id === active ? 0 : -1} disabled={tab.disabled}
                className={cx('ui-tabs__tab', tab.id === active && 'ui-tabs__tab--active')} onClick={() => select(index, false)}>{tab.label}</button>)}
        </div>
        {panel && <div role="tabpanel" id={`${base}-panel-${panel.id}`} aria-labelledby={`${base}-tab-${panel.id}`} tabIndex={0}
            className={cx('ui-tabs__panel', disableContentPaddings && 'ui-tabs__panel--flush')}>{panel.content}</div>}
    </div>;
}

export interface ExpandableSectionProps {
    headerText?: ReactNode;
    header?: ReactNode;
    headerDescription?: ReactNode;
    headerActions?: ReactNode;
    expanded?: boolean;
    defaultExpanded?: boolean;
    onChange?: NonCancelableEventHandler<{expanded: boolean}>;
    variant?: 'default' | 'footer' | 'container' | 'stacked' | 'inline';
    headingTagOverride?: 'h2' | 'h3' | 'h4' | 'h5';
    children?: ReactNode;
}

export function ExpandableSection({headerText, header, headerDescription, headerActions, expanded, defaultExpanded = false, onChange, variant = 'default', headingTagOverride, children}: ExpandableSectionProps) {
    const [own, setOwn] = useState(defaultExpanded);
    const open = expanded ?? own;
    const id = useId();
    const Heading = (headingTagOverride ?? 'div') as React.ElementType;
    return <div className={cx('ui-expandable', `ui-expandable--${variant}`, open && 'ui-expandable--open')}>
        <div className="ui-expandable__header">
            <Heading className="ui-expandable__heading">
                <button type="button" className="ui-expandable__toggle" aria-expanded={open} aria-controls={`${id}content`}
                    onClick={() => {
                        if (expanded == null) setOwn(!open);
                        fire(onChange, {expanded: !open});
                    }}>
                    <Icon name={open ? 'angle-down' : 'angle-right'}/>
                    <span>{headerText ?? header}</span>
                </button>
            </Heading>
            {headerActions && <div className="ui-expandable__actions">{headerActions}</div>}
        </div>
        {headerDescription && <div className="ui-expandable__description">{headerDescription}</div>}
        <div id={`${id}content`} className="ui-expandable__content" hidden={!open}>{children}</div>
    </div>;
}
