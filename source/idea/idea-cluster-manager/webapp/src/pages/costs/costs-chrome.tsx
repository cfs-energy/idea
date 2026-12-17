// The frame both Costs tabs share: the sticky period bar, the crumb line under it and the view row.
import {ReactNode, useRef} from 'react';
import {Button, ButtonDropdown, ButtonDropdownProps, cx, Popover, toast, usePhone, useScrollStrip} from '../../ui';
import {ReportingSummaryRequest} from '../../client/reporting-model';
import ReportingPeriodPicker, {REPORTING_PERIODS} from '../reporting/reporting-period-picker';
import {CostsView, VIEW_LABELS} from './costs-query';
import {shortDay} from './costs-data';

async function copyLink() {
    try {
        await navigator.clipboard.writeText(window.location.href);
        toast.success('Link copied. It opens this view for anyone with access.');
    } catch {
        toast.info("Couldn't copy the link. Copy it from the address bar.");
    }
}

/**
 * Period presets, Refresh, Copy link and (All costs) Export. Sticks under the app header on every
 * width; on a phone the period is one menu and the actions sit in an overflow menu.
 */
export function CostsToolbar({period, timezone, onPeriod, onRefresh, refreshing, status, exportItems, onExport, exporting, extra}: {
    period: ReportingSummaryRequest; timezone?: string; onPeriod: (value: ReportingSummaryRequest) => void;
    onRefresh: () => void; refreshing?: boolean; status?: ReactNode;
    exportItems?: ButtonDropdownProps.Items; onExport?: (id: string) => void; exporting?: boolean; extra?: ReactNode;
}) {
    const phone = usePhone();
    const label = REPORTING_PERIODS.find(option => option.value === period.period)?.label ?? 'This month';
    if (phone) return <>
        <div className="costs-bar" role="region" aria-label="Period and actions">
            <ButtonDropdown ariaLabel={`Period: ${label}`} items={REPORTING_PERIODS.map(option => ({id: option.value, text: option.value === 'custom' ? 'Custom dates' : option.label}))}
                onItemClick={({detail}) => onPeriod({period: detail.id as ReportingSummaryRequest['period']})}>{label}</ButtonDropdown>
            <span className="costs-bar__status" role="status">{status}</span>
            <ButtonDropdown variant="icon" ariaLabel="More actions" loading={refreshing || exporting} items={[
                {id: 'refresh', text: 'Refresh', iconName: 'refresh'},
                {id: 'copy', text: 'Copy link', iconName: 'copy'},
                ...(exportItems?.length ? [{text: 'Export', items: exportItems}] : [])
            ]} onItemClick={({detail}) => detail.id === 'refresh' ? onRefresh() : detail.id === 'copy' ? copyLink() : onExport?.(detail.id)}/>
        </div>
        {period.period === 'custom' && <ReportingPeriodPicker customOnly value={period} timezone={timezone} onChange={onPeriod}/>}
        {extra}
    </>;
    return <div className="costs-bar" role="region" aria-label="Period and actions">
        <ReportingPeriodPicker value={period} timezone={timezone} onChange={onPeriod}/>
        {extra}
        <span className="costs-bar__actions">
            <span className="costs-bar__status" role="status">{status}</span>
            <Button iconName="refresh" loading={refreshing} onClick={onRefresh}>Refresh</Button>
            <Button iconName="copy" onClick={copyLink}>Copy link</Button>
            {exportItems?.length ? <ButtonDropdown iconName="download" loading={exporting} items={exportItems} onItemClick={({detail}) => onExport?.(detail.id)}>Export</ButtonDropdown> : null}
        </span>
    </div>;
}

/** "Dec 1 – Dec 15, 2026 · Billed through Dec 12 · Updated 12:01 · Report details", then the scope chips. */
export function CostsCrumb({start, end, billedThrough, estimate, updatedText, notes, chips}: {
    start?: string; end?: string; billedThrough?: string | null; estimate?: boolean; updatedText?: string | null; notes?: string[]; chips?: ReactNode;
}) {
    const year = (day: string) => day.slice(0, 4);
    const parts = [
        start && end ? `${shortDay(start)}${year(start) !== year(end) ? `, ${year(start)}` : ''} – ${shortDay(end)}, ${year(end)}` : null,
        // a period that ends on or before the bill's last day has nothing left to bill: say so, not a later date
        estimate ? 'Estimate · Cost Explorer data unavailable' : billedThrough && end && billedThrough >= end ? 'Fully billed' : billedThrough ? `Billed through ${shortDay(billedThrough)}` : null,
        updatedText
    ].filter(Boolean);
    return <div className="costs-crumb-line">
        <span className="costs-crumb">{parts.join(' · ')}
            {!!notes?.length && <> · <Popover header="Report details" content={notes.slice(0, 3).join(' ')} dismissAriaLabel="Close report details" triggerType="custom">
                <Button variant="inline-link">Report details</Button>
            </Popover></>}
        </span>
        {chips}
    </div>;
}

/** The views as a row of links: one per view, the current one marked. Scrolls sideways on a phone. */
export function ViewNav({views, current, href}: {views: CostsView[]; current: CostsView; href: (view: CostsView) => string}) {
    const list = useRef<HTMLUListElement>(null);
    // the current view stays in sight past the edge fade (Breakdown sits past the edge on a phone); a side with
    // more views behind it fades out, so a clipped "AI" reads as more to scroll to
    const more = useScrollStrip(list, '[aria-current="page"]', current, views.length);
    return <nav className="costs-views" aria-label="Cost views">
        <ul ref={list} className={cx(more.start && 'ui-tabs__list--more-start', more.end && 'ui-tabs__list--more-end')}>{views.map(view => <li key={view}><a href={href(view)} aria-current={view === current ? 'page' : undefined}>{VIEW_LABELS[view]}</a></li>)}</ul>
    </nav>;
}
