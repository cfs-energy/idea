import React, {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {AppContext} from '../../common';
import {PORTAL_TASKS, hasAccess, permittedViews} from '../../navigation/task-navigation';
import {Button, cx, Icon, step, useOutsidePress} from '../../ui';
import {usePhone} from '../../common/use-media';
import {desktopStatus} from '../../pages/home/desktop-status';
import {jobStatusLabel} from '../../pages/hpc/jobs';

export interface JumpTarget {
    group: 'Pages' | 'Desktops' | 'Jobs'
    label: string
    detail?: string
    path: string
}

/** Every page the signed-in user can open, from the same gating as the side navigation. */
export function pageTargets(context: AppContext): JumpTarget[] {
    const settings = context.getClusterSettingsService();
    const targets: JumpTarget[] = [];
    for (const task of PORTAL_TASKS) {
        if (task.id === 'ssh-access' && !settings.isBastionHostDeployed()) continue;
        if (task.id === 'reports' && !settings.isCustomDashboardEnabled()) continue;
        const views = permittedViews(task, context);
        // one Settings entry: its three views carry the same label and resolve to the same page
        for (const view of task.id === 'settings' ? views.slice(0, 1) : views) {
            targets.push({group: 'Pages', label: view.label === task.title ? task.title : `${task.title}: ${view.label}`, path: view.path});
        }
    }
    targets.push({group: 'Pages', label: 'My account', path: '/home/account-settings'});
    return targets;
}

// Desktops and active jobs are read when the box opens, at most once a minute.
const LIVE_TTL_MS = 60000;
let live: {at: number; username: string; targets: JumpTarget[]} | undefined;

async function liveTargets(context: AppContext): Promise<JumpTarget[]> {
    const username = context.auth().getUsername();
    if (live && live.username === username && Date.now() - live.at < LIVE_TTL_MS) return live.targets;
    // a failed listing leaves the box searching pages
    const [desktops, jobs] = await Promise.all([
        hasAccess(context, 'desktop') ? context.client().virtualDesktop().listSessions({paginator: {page_size: 100}}).catch(() => undefined) : undefined,
        hasAccess(context, 'jobs') ? context.client().scheduler().listActiveJobs({paginator: {page_size: 100}}).catch(() => undefined) : undefined
    ]);
    const targets: JumpTarget[] = [
        ...(desktops?.listing ?? []).map(session => ({
            group: 'Desktops' as const, label: session.name ?? session.idea_session_id ?? 'Desktop',
            // the same state words as Home: Running, Stopped, Starting
            detail: [session.state && desktopStatus(session.state).text, session.server?.instance_type].filter(Boolean).join(' · '), path: '/home/virtual-desktops'
        })),
        ...(jobs?.listing ?? []).map(job => ({
            group: 'Jobs' as const, label: `${job.name ?? 'Job'}`,
            // the same state words as My jobs and Home: Provisioning, not "transition"
            detail: [job.job_id, job.queue, jobStatusLabel(job)].filter(Boolean).join(' · '), path: '/home/active-jobs'
        }))
    ];
    live = {at: Date.now(), username, targets};
    return targets;
}

export const resetJumpCache = () => { live = undefined; };

const MAX_RESULTS = 12;

export function matchTargets(targets: JumpTarget[], query: string, limit = MAX_RESULTS): JumpTarget[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return targets.filter(target => target.group === 'Pages').slice(0, limit);
    return targets.filter(target => {
        const text = `${target.label} ${target.detail ?? ''} ${target.group}`.toLowerCase();
        return words.every(word => text.includes(word));
    }).slice(0, limit);
}

/** The header's jump box (combobox): pages, the user's desktops and active jobs. Cmd/Ctrl+K focuses it.
 * On a phone it is a search button that opens the box as a full-width sheet over the page. */
export function JumpBox() {
    const phone = usePhone();
    const [sheet, setSheet] = useState(false);
    const [query, setQuery] = useState('');
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(0);
    const [extra, setExtra] = useState<JumpTarget[]>([]);
    const input = useRef<HTMLInputElement>(null);
    const root = useRef<HTMLDivElement>(null);
    const listId = useId();
    const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
                event.preventDefault();
                setSheet(true);
                input.current?.focus();
                input.current?.select();
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);

    useEffect(() => {
        if (!open) return;
        let current = true;
        void liveTargets(AppContext.get()).then(targets => { if (current) setExtra(targets); });
        return () => { current = false; };
    }, [open]);

    // open is a dependency so access granted or revoked since the last look is picked up
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const pages = useMemo(() => pageTargets(AppContext.get()), [open]);
    const matches = useMemo(() => matchTargets([...pages, ...extra], query, Infinity), [pages, extra, query]);
    const results = matches.slice(0, MAX_RESULTS);
    const more = matches.length - results.length;
    const close = useCallback(() => setOpen(false), []);
    useOutsidePress([root], close, open);
    const sheetOpen = phone && sheet;
    const searchButton = useRef<HTMLElement>(null);
    const closeSheet = () => {
        setSheet(false);
        setOpen(false);
        setQuery('');
        // back to the search button, which renders again once the sheet is gone
        setTimeout(() => searchButton.current?.querySelector('button')?.focus());
    };
    useEffect(() => {
        if (sheetOpen) input.current?.focus();
    }, [sheetOpen]);
    // a tap on the dimmed page below the sheet closes it
    useOutsidePress([root], () => closeSheet(), sheetOpen);

    const go = (target?: JumpTarget) => {
        if (!target) return;
        setOpen(false);
        setSheet(false);
        setQuery('');
        input.current?.blur();
        AppContext.get().routeTo(target.path);
    };

    const onKeyDown = (event: React.KeyboardEvent) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            if (results.length) setActive(step(open ? active : -1, event.key === 'ArrowDown' ? 1 : -1, results.length));
        } else if (event.key === 'Enter') {
            if (open && results[active]) {
                event.preventDefault();
                go(results[active]);
            }
        } else if (event.key === 'Escape') {
            if (sheetOpen) closeSheet();
            else if (open) setOpen(false);
            else if (query) setQuery('');
            else input.current?.blur();
        }
    };

    if (phone && !sheet) {
        return <span ref={searchButton} className="idea-header__search">
            <Button variant="icon" iconName="search" ariaLabel="Jump to a page, desktop or job" onClick={() => setSheet(true)}/>
        </span>;
    }

    let group: string | undefined;
    return <div ref={root} className={cx('idea-jump', sheetOpen && 'idea-jump--sheet')} role="search">
        <label className="idea-jump__field">
            <Icon name="search" size="small"/>
            <span className="ui-sr-only">Jump to</span>
            <input ref={input} type="text" role="combobox" autoComplete="off" spellCheck={false} className="idea-jump__input"
                   placeholder="Jump to a page, desktop or job" value={query}
                   aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
                   aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
                   onChange={event => { setQuery(event.target.value); setActive(0); setOpen(true); }}
                   onFocus={() => setOpen(true)} onKeyDown={onKeyDown}/>
            {!sheetOpen && <kbd className="idea-jump__hint" aria-hidden="true">{mac ? '⌘K' : 'Ctrl K'}</kbd>}
            {sheetOpen && <Button variant="icon" iconName="close" ariaLabel="Close search" onClick={closeSheet}/>}
        </label>
        <ul id={listId} role="listbox" aria-label="Jump to" className="ui-popup idea-jump__list" hidden={!open && !sheetOpen}>
            {(open || sheetOpen) && results.map((target, index) => {
                const heading = target.group !== group ? (group = target.group) : undefined;
                return <React.Fragment key={`${target.group}:${target.label}:${target.detail ?? ''}:${index}`}>
                    {heading && <li role="presentation" className="ui-menu__group">{heading}</li>}
                    <li id={`${listId}-${index}`} role="option" aria-selected={index === active}
                        className={cx('idea-jump__option', index === active && 'idea-jump__option--active')}
                        onMouseEnter={() => setActive(index)}
                        // mousedown, so the input keeps focus and the list is not torn down before the click lands
                        onMouseDown={event => { event.preventDefault(); go(target); }}>
                        <span>{target.label}</span>
                        {target.detail && <span className="idea-jump__detail mono">{target.detail}</span>}
                    </li>
                </React.Fragment>;
            })}
            {(open || sheetOpen) && (more > 0 || (!sheetOpen && results.length > 0)) && <li role="presentation" className="idea-jump__more">
                <span>{more > 0 ? `${more} more ${more === 1 ? 'match' : 'matches'}. Type more to narrow the list.` : `${results.length} ${results.length === 1 ? 'match' : 'matches'}`}</span>
                <span className="idea-jump__keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> select <kbd>Enter</kbd> open <kbd>Esc</kbd> close</span>
            </li>}
            {(open || sheetOpen) && results.length === 0 && <li role="presentation" className="idea-jump__empty">Nothing matches "{query}"</li>}
        </ul>
    </div>;
}
