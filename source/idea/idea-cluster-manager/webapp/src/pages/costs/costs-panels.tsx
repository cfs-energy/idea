// The panels of a Costs overview: spend mix, budget burn, waste, breakdown, movers and the phone briefing.
import {CSSProperties, ReactNode, useState} from 'react';
import {Badge, Button, Container, Header, Icon, Link, SegmentedControl, Select, StatusIndicator, Table, useMedia, usePhone} from '../../ui';
import {ReportingBudget} from '../../client/reporting-model';
import {ADJUSTMENT_LABEL, money, numeric, percent, signedMoney} from '../reporting/reporting-format';
import {Missing} from '../reporting/costs-ui';
import {basisMoney, BUDGET_STATUS, budgetHeadroom, budgetPeriodText, budgetRollup, budgetSourceGap, budgetStatus, delta, Mover, shareOf, shareText, Waste} from './costs-data';

export function Delta({value}: {value: ReturnType<typeof delta>}) {
    return <span className="costs-change mono">
        {value.direction === 'up' && <Icon name="arrow-up" size="small"/>}
        {value.direction === 'down' && <Icon name="arrow-down" size="small"/>}
        {value.text}
    </span>;
}

/** The word "Estimate" beside a figure that isn't from the bill. */
export const EstimateTag = () => <span className="costs-basis">Estimate</span>;

export interface MixPart {key: string; label: string; color: string; value: number | null; href: string; delta?: ReturnType<typeof delta>; note?: ReactNode; estimate?: boolean; info?: string;
    /** shown in place of the amount when the scope has none by design ("Not attributed to projects") */
    absent?: string}

/** One stacked strip of what the money paid for, and a tile per kind hanging from it. */
export function SpendMix({parts, currency, title = 'Where the money went'}: {parts: MixPart[]; currency: string; title?: string}) {
    const shown = parts.filter(part => (part.value ?? 0) > 0);
    const total = shown.reduce((sum, part) => sum + (part.value ?? 0), 0);
    // the same share words as every table: a small part reads "<1%", never "0%"
    const share = (value: number | null) => shareText(value, total);
    return <section className="costs-mix" aria-label={title}>
        {total > 0 && <div className="costs-stack costs-mix__strip" role="img" aria-label={`Split: ${shown.map(part => `${part.label} ${share(part.value)}`).join(', ')}`}>
            {shown.map(part => <span key={part.key} className="costs-stack__part" style={{flexGrow: part.value ?? 0, '--swatch': part.color} as CSSProperties}/>)}
        </div>}
        <ul className="costs-mix__tiles">
            {parts.map(part => <li key={part.key}>
                <a className="costs-mix__tile" href={part.href} aria-label={`${part.label}: ${part.value == null ? part.absent ?? 'not available' : basisMoney(part.value, currency, part.estimate)}${part.estimate && part.value != null ? ', estimate' : ''}. Open ${part.label}`}>
                    <span className="costs-mix__label"><span className="costs-swatch" style={{'--swatch': part.color} as CSSProperties}/>{part.label}<span className="costs-mix__share mono">{share(part.value)}</span></span>
                    {part.value == null && part.absent ? <span className="costs-mix__absent">{part.absent}</span>
                        : <span className="costs-mix__value mono">{part.value == null ? 'Not available' : basisMoney(part.value, currency, part.estimate)}{part.estimate && part.value != null && <EstimateTag/>}</span>}
                    {part.delta && <Delta value={part.delta}/>}
                    {part.note && <span className="costs-mix__note">{part.note}</span>}
                </a>
            </li>)}
        </ul>
    </section>;
}

/** A bullet bar: spent solid, the forecast beyond it hatched, a tick at the limit. */
export function BurnBar({budget, currency}: {budget: ReportingBudget; currency: string}) {
    const limit = numeric(budget.limit) ?? 0, spent = numeric(budget.spent) ?? 0, forecast = numeric(budget.forecast);
    const scale = Math.max(limit, spent, forecast ?? 0) || 1;
    const tone = BUDGET_STATUS[budgetStatus(budget)].tone;
    const text = `spent ${money(spent, currency)} of ${money(limit, currency)}${budget.pct_at_forecast != null ? `, forecast ${percent(budget.pct_at_forecast)}` : ''}`;
    return <span className={`costs-burnbar costs-tone--${tone}`} role="meter" aria-label={`${budget.project} budget`} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.round(budget.pct_at_forecast ?? (limit ? spent / limit * 100 : 0))} aria-valuetext={text}>
        <span className="costs-burnbar__spent" style={{width: `${spent / scale * 100}%`}}/>
        {forecast != null && forecast > spent && <span className="costs-burnbar__forecast" style={{left: `${spent / scale * 100}%`, width: `${(forecast - spent) / scale * 100}%`}}/>}
        {limit > 0 && <span className="costs-burnbar__limit" style={{left: `${Math.min(100, limit / scale * 100)}%`}}/>}
    </span>;
}

const StatusWord = ({budget}: {budget: ReportingBudget}) => <StatusIndicator type={BUDGET_STATUS[budgetStatus(budget)].type}>{BUDGET_STATUS[budgetStatus(budget)].label}</StatusIndicator>;

/** Budget burn: the roll-up line, then one row per project, the furthest over first. */
export function BudgetBurn({budgets, currency, projectHref, emptyAction, max = 5, title = 'Budgets', description, empty, period, rows: withRows = true, more, costExplorer}: {
    budgets: ReportingBudget[]; currency: string; projectHref?: (budget: ReportingBudget) => string | undefined; emptyAction?: ReactNode; max?: number; title?: string; description?: ReactNode;
    empty?: string; period?: string;
    /** one project's Cost Explorer spend this month, to set beside its monthly budget's AWS figure */
    costExplorer?: number | null;
    /** one row per budget; off for the compact summary beside the hero, where the full table sits lower on the page */
    rows?: boolean; more?: ReactNode;
}) {
    const [all, setAll] = useState(false);
    const phone = usePhone();
    // AWS Budgets report each budget's current period, whatever period the page shows
    const note = period && period !== 'this_month' ? 'Current budget period, as AWS Budgets reports it.' : undefined;
    const rollup = budgetRollup(budgets);
    const sorted = [...budgets].sort((a, b) => (b.pct_at_forecast ?? -1) - (a.pct_at_forecast ?? -1));
    const rows = all ? sorted : sorted.slice(0, max);
    // annual and quarterly budgets join the monthly sum as a share: say so beside the sum
    const units = new Set(budgets.filter(budget => budget.monthly_limit != null).map(budget => budget.time_unit));
    const shares = ([['ANNUALLY', 'annual', '1/12'], ['QUARTERLY', 'quarterly', '1/3']] as const).filter(([unit]) => units.has(unit));
    const converted = rollup.counted > 0 && shares.length ? `${shares.map(([, word]) => word).join(' and ').replace(/^./, c => c.toUpperCase())} budgets count as ${shares.map(([, , part]) => part).join(' and ')}.` : '';
    const gaps = budgets.map(budget => ({budget, gap: budgetSourceGap(budget, costExplorer)})).filter((entry): entry is {budget: ReportingBudget; gap: NonNullable<ReturnType<typeof budgetSourceGap>>} => !!entry.gap);
    const counts = [rollup.over && `${rollup.over} over or forecast over`, rollup.near && `${rollup.near} near`].filter(Boolean).join(' · ');
    const showRows = withRows;
    const flagged = (...statuses: string[]) => sorted.filter(budget => statuses.includes(budgetStatus(budget))).map(budget => budget.project);
    return <Container className="costs-budgets" header={<Header variant="h2" description={[description, note].filter(Boolean).join(' ') || undefined}>{title}</Header>}>
        {!budgets.length ? <p className="costs-empty">{empty ?? 'No project has an AWS budget yet.'}{emptyAction && <> {emptyAction}</>}</p> : <>
            <p className="costs-rollup mono">{rollup.counted > 0
                ? <>{converted ? 'Monthly equivalent: ' : ''}AWS Budgets forecast {money(rollup.forecast, currency)} of {money(rollup.limit, currency)} a month{rollup.pct != null && <> ({percent(rollup.pct)})</>}</>
                : `${budgets.length} ${budgets.length === 1 ? 'budget' : 'budgets'}`}</p>
            {converted && <p className="costs-caption">{converted}</p>}
            {gaps.map(({budget, gap}) => <p key={budget.budget_name} className="costs-caption">{`AWS Budgets counts ${money(gap.budgets, currency)}; Cost Explorer shows ${money(gap.costExplorer, currency)} for this project${budgets.length > 1 ? ` (${budget.project})` : ''}. Budgets include costs tagged outside IDEA.`}</p>)}
            {counts && <p className="costs-rollup costs-rollup__counts">{counts}</p>}
            {rollup.excluded.length > 0 && rollup.counted > 0 && <p className="costs-caption">{rollup.excluded.length} {rollup.excluded.length === 1 ? 'budget is' : 'budgets are'} left out of the monthly sum because {rollup.excluded.length === 1 ? 'its period does' : 'their periods do'} not convert to a month.</p>}
            {showRows && <ul className="costs-burnrows">
                {rows.map(budget => {
                    const href = projectHref?.(budget);
                    return <li key={`${budget.project}:${budget.budget_name}`} className="costs-burnrow">
                        <span className="costs-burnrow__name">{href ? <Link href={href}>{budget.project}</Link> : budget.project}
                            <span className="costs-burnrow__sub">{[budget.budget_name !== budget.project && budget.budget_name, budgetPeriodText(budget, currency)].filter(Boolean).join(' · ')}</span></span>
                        <BurnBar budget={budget} currency={currency}/>
                        <span className="costs-burnrow__figures mono">{money(budget.spent, currency)} / {money(budget.limit, currency)}{budget.pct_at_forecast != null && <> · {percent(budget.pct_at_forecast)} forecast</>}</span>
                        <span className="costs-burnrow__status"><StatusWord budget={budget}/></span>
                    </li>;
                })}
            </ul>}
            {!showRows && (flagged('over', 'forecast_over').length > 0 || flagged('near').length > 0) && <p className="costs-caption">
                {[flagged('over').length && `Over: ${flagged('over').join(', ')}`, flagged('forecast_over').length && `Forecast over: ${flagged('forecast_over').join(', ')}`, flagged('near').length && `Near: ${flagged('near').join(', ')}`].filter(Boolean).join(' · ')}</p>}
            {!showRows && more}
            {showRows && sorted.length > max && (more ?? <Button variant="inline-link" onClick={() => setAll(value => !value)}>{all ? 'Show fewer' : `All ${sorted.length} budgets`}</Button>)}
        </>}
    </Container>;
}

/**
 * The full budgets table, for the bottom of All costs. Money is mono and right-aligned; the status leads, so
 * "Over budget" is never the column that scrolls out of view. Under 1280px (a sidebar beside it) the seven
 * columns don't fit: each budget becomes a row of the list, every figure kept.
 */
export function BudgetsTable({budgets, currency, projectHref}: {budgets: ReportingBudget[]; currency: string; period?: string; projectHref?: (budget: ReportingBudget) => string | undefined}) {
    const narrow = useMedia('(max-width: 1279px)');
    if (!budgets.length) return null;
    const amount = (value: string | null | undefined) => numeric(value) == null ? <Missing/> : money(value, currency);
    const sorted = [...budgets].sort((a, b) => (b.pct_at_forecast ?? -1) - (a.pct_at_forecast ?? -1));
    const name = (budget: ReportingBudget) => {const href = projectHref?.(budget); return href ? <Link href={href}>{budget.project}</Link> : budget.project;};
    const sub = (budget: ReportingBudget) => [budget.budget_name, budgetPeriodText(budget, currency)].filter(Boolean).join(' · ');
    const header = <Header variant="h2" counter={`(${budgets.length})`} description="Each budget's own current period: limit, spent and forecast as AWS Budgets reports them. Headroom is the limit minus the forecast.">Project budgets</Header>;
    if (narrow) return <Container className="costs-budgets" header={header}>
        <ul className="costs-burnrows" aria-label="Project budgets">{sorted.map(budget => {
            const left = budgetHeadroom(budget);
            return <li key={`${budget.project}:${budget.budget_name}`} className="costs-burnrow">
                <span className="costs-burnrow__name">{name(budget)}<span className="costs-burnrow__sub">{sub(budget)}</span></span>
                <span className="costs-burnrow__status"><StatusWord budget={budget}/></span>
                <BurnBar budget={budget} currency={currency}/>
                <span className="costs-burnrow__figures mono">{`Spent ${money(budget.spent, currency)} of ${money(budget.limit, currency)}`}
                    {' · '}<span className="costs-nowrap">AWS forecast {amount(budget.forecast)}{budget.pct_at_forecast != null && ` (${percent(budget.pct_at_forecast)})`}</span>
                    {' · '}<span className="costs-nowrap">Headroom {left == null ? <Missing/> : <span>{money(left, currency)}</span>}</span></span>
            </li>;
        })}</ul>
    </Container>;
    return <Table<ReportingBudget> header={header}
        items={sorted} trackBy={budget => `${budget.project}:${budget.budget_name}`} ariaLabels={{tableLabel: 'Project budgets'}} stickyColumns={{first: 1}}
        columnDefinitions={[
            {id: 'project', header: 'Project', isRowHeader: true, minWidth: 180, cell: budget => <span className="costs-cell-stack">{name(budget)}<span className="costs-cell-sub">{sub(budget)}</span></span>},
            {id: 'status', header: 'Status', cell: budget => <StatusWord budget={budget}/>},
            {id: 'burn', header: 'Forecast used', minWidth: 160, cell: budget => <span className="costs-burncell"><BurnBar budget={budget} currency={currency}/><span className="mono">{budget.pct_at_forecast == null ? '—' : percent(budget.pct_at_forecast)}</span></span>},
            {id: 'limit', header: 'Limit', align: 'end', cell: budget => amount(budget.limit)},
            {id: 'spent', header: 'Spent', align: 'end', cell: budget => amount(budget.spent)},
            {id: 'forecast', header: 'AWS forecast', align: 'end', cell: budget => amount(budget.forecast)},
            {id: 'headroom', header: 'Headroom', align: 'end', cell: budget => {const left = budgetHeadroom(budget); return left == null ? <Missing/> : money(left, currency);}}
        ]}/>;
}

export interface WasteLink {href: string; label: string}
/**
 * The money that bought nothing, said once, each row with the one place to act on it. Every figure
 * here is an estimate: from CPU measurements, idle checks and list prices.
 */
export function WastePanel({waste, currency, personal = false, links, people, label = name => name, owner, empty}: {
    waste: Waste; currency: string; personal?: boolean; links: {cores: string; idle: string; orphaned?: string}; people?: (name: string) => string | undefined; label?: (name: string) => string;
    /** another person's waste, read by an administrator: "their", not "your" */
    owner?: string;
    /** what to say when nothing is waste, where the usual sentence names things the scope doesn't have */
    empty?: string;
}) {
    const their = owner ? 'their ' : 'your ';
    const rows = [
        waste.cores && {key: 'cores', title: 'Unused cores', row: waste.cores, href: links.cores, link: 'Jobs with the most unused cores',
            text: `${basisMoney(waste.cores.cost, currency, true)} of ${waste.cores.covered != null ? `${money(waste.cores.covered, currency)} in ` : ''}${personal ? their : ''}measured jobs paid for cores that sat idle (${waste.cores.count.toLocaleString()} ${waste.cores.count === 1 ? 'job' : 'jobs'}).`},
        waste.idle && {key: 'idle', title: 'Idle desktops', row: waste.idle, href: links.idle, link: 'Desktops with the most idle time',
            text: `${basisMoney(waste.idle.cost, currency, true)} of ${waste.idle.covered != null ? `${money(waste.idle.covered, currency)} in ` : ''}${personal ? their : ''}desktop time ran with nobody connected (${waste.idle.count.toLocaleString()} ${waste.idle.count === 1 ? 'desktop' : 'desktops'}).`},
        waste.orphaned && links.orphaned && {key: 'orphaned', title: personal ? (owner ? 'Disks still paid for' : 'Disks you still pay for') : 'Orphaned storage', row: waste.orphaned, href: links.orphaned, link: personal ? (owner ? `${owner}'s desktop disks` : 'Your desktop disks') : 'Orphaned storage',
            text: personal ? `${basisMoney(waste.orphaned.cost, currency, true)} on ${waste.orphaned.count} ${waste.orphaned.count === 1 ? 'disk' : 'disks'} of stopped desktops.`
                : `${basisMoney(waste.orphaned.cost, currency, true)} on ${waste.orphaned.count} ${waste.orphaned.count === 1 ? 'item' : 'items'} nobody can use: detached desktop disks and the data of removed accounts.`}
    ].filter(Boolean) as {key: string; title: string; row: NonNullable<Waste['cores']>; href: string; link: string; text: string}[];
    const share = waste.spend && waste.spend > 0 && waste.total > 0 ? ` · ${percent(waste.total / waste.spend * 100)} of ${waste.basis ?? 'spend'}` : '';
    return <Container className="costs-waste" header={<Header variant="h2" actions={<Badge>Estimate</Badge>}
        description={rows.length ? <span className="mono">{basisMoney(waste.total, currency, true)}{share}</span> : undefined}>{personal ? 'Could save' : 'Waste'}</Header>}>
        {!rows.length ? <p className="costs-empty">{empty ?? (personal ? (owner ? 'Nothing to trim this period: their measured jobs used most of the cores they asked for and their desktops stopped when idle.' : 'Nothing to trim this period. Your measured jobs used most of the cores they asked for and your desktops stopped when idle.')
            : 'Nothing measured as waste this period: no idle desktop time, unused cores or orphaned storage worth showing.')}</p>
            : <ul className="costs-wasterows">{rows.map(row => <li key={row.key} className="costs-wasterow">
                <div className="costs-wasterow__head"><span className="costs-wasterow__title">{row.title}</span><span className="mono costs-wasterow__amount">{basisMoney(row.row.cost, currency, true)}</span></div>
                <p className="costs-wasterow__text">{row.text}</p>
                {!personal && row.row.top.length > 0 && <p className="costs-wasterow__top">{row.row.sample != null && row.row.sample < row.row.count && <span>{`Most in the ${row.row.sample} listed ${row.row.sample === 1 ? 'job' : 'jobs'}: `}</span>}{row.row.top.map((entry, i) => {
                    const href = people?.(entry.name);
                    return <span key={entry.name}>{i > 0 && ' · '}{href ? <Link href={href}>{label(entry.name)}</Link> : label(entry.name)} <span className="mono">{basisMoney(entry.cost, currency, true)}</span></span>;
                })}</p>}
                <Link href={row.href}>{row.link}</Link>
            </li>)}</ul>}
    </Container>;
}

export interface BreakdownRow {key: string; name: string; value: number; href?: string; detail?: string; title?: string}
/** Who or what the money went to: a ranked list with share bars, Other, and a total that adds up. */
export function BreakdownPanel({title, options, selected, onSelect, rows, currency, totalLabel, total, more, info, loading, error, adjustment = null}: {
    title: string; options: {id: string; text: string}[]; selected: string; onSelect: (id: string) => void; rows: BreakdownRow[]; currency: string;
    totalLabel: string; total: number | null; more?: ReactNode; info?: ReactNode; loading?: boolean; error?: ReactNode;
    /** a person's billed total less their rows, which are at the cluster's rate: a row of its own, either sign */
    adjustment?: number | null;
}) {
    const limit = 10;
    const phone = usePhone();
    // a server "Other" row is everyone after the named ones: it joins the rest, and goes last
    const named = rows.filter(row => row.key !== 'Other'), serverOther = rows.find(row => row.key === 'Other');
    const top = named.slice(0, limit), rest = named.slice(limit);
    const other = rest.reduce((sum, row) => sum + row.value, 0) + (serverOther?.value ?? 0);
    const listed = rows.reduce((sum, row) => sum + Math.max(0, row.value), 0);
    // rows over the total (a negative adjustment) are shares of the rows, so no bar passes 100%
    const base = total && total > 0 && !(adjustment != null && adjustment < 0) ? total : listed;
    // the rows must add up to the total under them: what no row accounts for is a row of its own
    const unattributed = total != null && total - listed - (adjustment ?? 0) >= 0.5 ? total - listed - (adjustment ?? 0) : 0;
    const width = (value: number) => `${shareOf(value, base) ?? 0}%`;
    const pct = (value: number) => base > 0 ? percent(shareOf(value, base)) : '';
    return <Container className="costs-breakdown" header={<Header variant="h2" info={info} actions={more}>{title}</Header>}>
        <div className="costs-breakdown__switch">{phone
            ? <Select ariaLabel="Break down by" selectedOption={{value: selected, label: options.find(option => option.id === selected)?.text ?? selected}}
                options={options.map(option => ({value: option.id, label: option.text}))} onChange={({detail}) => onSelect(detail.selectedOption.value ?? selected)}/>
            : <SegmentedControl label="Break down by" selectedId={selected} options={options} onChange={({detail}) => onSelect(detail.selectedId)}/>}</div>
        {error ? <div className="costs-empty">{error}</div> : loading && !rows.length ? <ul className="costs-skeleton-list" aria-busy="true" aria-label="Loading">{[0, 1, 2, 3].map(i => <li key={i}><span className="costs-skeleton"/></li>)}</ul>
            : !rows.length && adjustment == null ? <p className="costs-empty">No spend to break down in this period.</p>
            : <table className="costs-ranked" aria-label={title}>
                <thead className="ui-sr-only"><tr><th scope="col">Name</th><th scope="col">Share</th><th scope="col">Amount</th></tr></thead>
                <tbody>
                    {top.map(row => <tr key={row.key}>
                        <th scope="row"><span className="costs-ranked__name" title={row.title}>{row.href ? <Link href={row.href}>{row.name}</Link> : row.name}</span>
                            {row.detail && <span className="costs-ranked__detail mono">{row.detail}</span>}</th>
                        <td className="costs-ranked__bar"><span className="costs-ranked__track"><span style={{width: width(row.value)}}/></span><span className="mono costs-ranked__pct">{pct(row.value)}</span></td>
                        <td className="mono costs-ranked__amount">{money(row.value, currency)}</td>
                    </tr>)}
                    {(rest.length > 0 || serverOther) && <tr className="costs-ranked__other">
                        <th scope="row">{rest.length ? `Other (${rest.length.toLocaleString()}${serverOther ? '+' : ''})` : 'Other'}</th>
                        <td className="costs-ranked__bar"><span className="costs-ranked__track"><span style={{width: width(other)}}/></span><span className="mono costs-ranked__pct">{pct(other)}</span></td>
                        <td className="mono costs-ranked__amount">{money(other, currency)}</td>
                    </tr>}
                    {unattributed > 0 && <tr className="costs-ranked__other">
                        <th scope="row"><span title="Spend in the total that the rows above don't name: jobs without a measured owner, or spend not split this way.">Not attributed</span></th>
                        <td className="costs-ranked__bar"><span className="costs-ranked__track"><span style={{width: width(unattributed)}}/></span><span className="mono costs-ranked__pct">{pct(unattributed)}</span></td>
                        <td className="mono costs-ranked__amount">{money(unattributed, currency)}</td>
                    </tr>}
                    {adjustment != null && <tr className="costs-ranked__other">
                        <th scope="row"><span title="Job rows are on-demand estimates at one cluster-wide rate, so a job costs the same on every page. This line takes them to what AWS billed.">{ADJUSTMENT_LABEL}</span></th>
                        <td className="costs-ranked__bar"><span className="costs-ranked__track"><span style={{width: width(Math.max(0, adjustment))}}/></span><span className="mono costs-ranked__pct">{adjustment > 0 ? pct(adjustment) : ''}</span></td>
                        <td className="mono costs-ranked__amount">{signedMoney(adjustment, currency)}</td>
                    </tr>}
                </tbody>
                <tfoot><tr><th scope="row">{totalLabel}</th><td/><td className="mono costs-ranked__amount">{money(total ?? base, currency)}</td></tr></tfoot>
            </table>}
    </Container>;
}

/** Who moved the most since the period before, either way. Not good or bad: just the size of the change. */
export function TopMovers({lists, currency, label, loading, error, onRetry, noPrior = false}: {
    lists: {title: string; rows: Mover[]; href: (row: Mover) => string | undefined}[]; currency: string; label: string; loading?: boolean; error?: string; onRetry?: () => void;
    /** the period before has no spend at all: say so instead of listing everyone as new */
    noPrior?: boolean;
}) {
    const signed = (value: number) => `${value >= 0 ? '+' : '−'}${money(Math.abs(value), currency)}`;
    return <Container className="costs-movers" header={<Header variant="h2" description={`Change vs ${label}, the same days of the period before`}>Biggest changes</Header>}>
        {error ? <p className="costs-empty">{error} {onRetry && <Button variant="inline-link" onClick={onRetry}>Try again</Button>}</p>
            : noPrior && !loading ? <p className="costs-empty">No spend recorded for {label}, so there is nothing to compare with.</p>
            : <div className="costs-movers__lists">{lists.map(list => <section key={list.title} aria-label={list.title}>
                <h3 className="costs-subhead">{list.title}</h3>
                {loading ? <ul className="costs-skeleton-list" aria-busy="true" aria-label="Loading">{[0, 1, 2].map(i => <li key={i}><span className="costs-skeleton"/></li>)}</ul>
                    : !list.rows.length ? <p className="costs-empty">No change worth showing vs {label}.</p>
                    : <ul className="costs-moverows">{list.rows.map(row => {
                        const href = list.href(row);
                        return <li key={row.key} className="costs-moverow">
                            <span className="costs-moverow__name">{href ? <Link href={href}>{row.label}</Link> : row.label}
                                <span className="costs-moverow__sub mono">{money(row.before, currency)} → {money(row.now, currency)}</span></span>
                            <span className="costs-moverow__change mono">{signed(row.change)}<span className="costs-moverow__pct">{row.before > 0 ? ` (${row.change >= 0 ? '+' : '−'}${percent(Math.abs(row.change) / row.before * 100)})` : row.now > 0 ? ' new' : ''}</span></span>
                        </li>;
                    })}</ul>}
            </section>)}</div>}
    </Container>;
}

/** On phones and tablets, the four answers in four lines, each a jump to its panel. */
export function Briefing({items}: {items: {id: string; text: ReactNode}[]}) {
    if (!items.length) return null;
    return <nav className="costs-briefing" aria-label="In brief">
        <ul>{items.map(item => <li key={item.id}><a href={`#${item.id}`} onClick={event => {
            event.preventDefault();
            const target = document.getElementById(item.id);
            target?.scrollIntoView?.({block: 'start'});
            target?.focus({preventScroll: true});
        }}>{item.text}<Icon name="angle-right" size="small"/></a></li>)}</ul>
    </nav>;
}

/** A removable filter in the crumb line: "User: Ada ×". */
export function ScopeChip({label, onRemove}: {label: string; onRemove: () => void}) {
    return <span className="costs-chip">{label}<button type="button" className="costs-chip__remove" aria-label={`Remove ${label}`} onClick={onRemove}><Icon name="close" size="small"/></button></span>;
}
