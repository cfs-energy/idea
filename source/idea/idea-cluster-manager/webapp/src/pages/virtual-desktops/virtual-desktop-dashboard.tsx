/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import React, {Component, useEffect, useState} from "react";
import {Alert, Button, Container, Header, Link, formatMoney} from "../../ui";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import {withRouter} from "../../navigation/navigation-utils";
import {BarList, BarListItem} from "../../components/bar-list";
import {StackedStatusBar, StatusSegment} from "../../components/stacked-status-bar";
import {DesktopCosts, desktopRate, rateKey, readRatesForOwners} from "./desktop-costs";
import {ReportingInsights} from "../../client/reporting-model";
import {RUNNING_STATES, STATE_GROUPS} from "./components/virtual-desktop-session-status-indicator";
import "./virtual-desktop-dashboard.css";

export interface VirtualDesktopDashboardProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

export interface VirtualDesktopDashboardState {
    indexName?: string
    settingsFailed: boolean
    reloadKey: number
}

interface Bucket {key: string, doc_count: number, name?: Terms, types?: Terms, os?: Terms}
interface Terms {buckets?: Bucket[], sum_other_doc_count?: number, doc_count?: number, types?: Terms, owners?: Terms}

/** The Sessions tab with the filters it reads from the URL (state, base_os, instance_type, stack_id, q). */
export const sessionsHref = (params: Record<string, string> = {}) => {
    const query = new URLSearchParams(params).toString()
    return `#/virtual-desktop/sessions${query ? `?${query}` : ''}`
}

// a quoted phrase for the free-text search, for fields the session listing has no exact filter on
const phrase = (value: string) => ({q: `"${value.replace(/"/g, '')}"`})

// one state mapping for the dashboard, the list summary and the table (see the status indicator)
export {STATE_GROUPS, RUNNING_STATES}

interface Breakdown {
    agg: string
    title: string
    field: string
    filter: (key: string) => Record<string, string>
    label?: (bucket: Bucket) => string
}

const BREAKDOWNS: Breakdown[] = [
    {agg: 'instance_type', title: 'Instance types', field: 'server.instance_type.raw', filter: key => ({instance_type: key})},
    {agg: 'software_stack', title: 'Software stacks', field: 'software_stack.stack_id.raw', filter: key => ({stack_id: key}), label: bucket => bucket.name?.buckets?.[0]?.key || bucket.key},
    {agg: 'base_os', title: 'Operating systems', field: 'base_os.raw', filter: key => ({base_os: key}), label: bucket => Utils.getOsTitle(bucket.key)},
    // shortcut: project and zone link through the free-text search, which can also match other fields; add exact filter keys to the session listing API when that matters
    {agg: 'project', title: 'Projects', field: 'project.title.raw', filter: phrase},
    {agg: 'availability_zone', title: 'Availability zones', field: 'server.availability_zone.raw', filter: phrase}
]

const AGGREGATIONS = {
    state: {terms: {field: 'state.raw', size: 20}},
    // per owner, because a desktop is priced at its owner's recorded rate, as the Sessions list prices it
    running: {filter: {terms: {'state.raw': RUNNING_STATES}}, aggs: {owners: {terms: {field: 'owner.raw', size: 1000}, aggs: {types: {terms: {field: 'server.instance_type.raw', size: 100}, aggs: {os: {terms: {field: 'base_os.raw', size: 100, missing: ''}}}}}}}},
    ...Object.fromEntries(BREAKDOWNS.map(spec => [spec.agg, {
        terms: {field: spec.field, size: 100},
        ...(spec.agg === 'software_stack' ? {aggs: {name: {terms: {field: 'software_stack.name.raw', size: 1}}}} : {})
    }]))
}

export interface RunningRate {
    count: number
    // null when no running desktop has a rate to price it with
    rate: number | null
    // desktops priced at the month's average desktop rate because their size has no recorded rate or list price
    averaged: number
    // desktops with no rate at all
    unpriced: number
}

// Each desktop is shown at cents on Sessions, so the total adds the cent figures, not the raw rates.
const toCents = (rate: number) => Math.round(rate * 100) / 100

/**
 * What the running desktops cost per hour: each size at its recorded rate or list price (the rates My desktops and the
 * launch panel show), a size with none at this month's average desktop rate, and a size with neither is
 * counted as unpriced, never as zero.
 */
export function runningRate(types: Bucket[], rates: Map<string, number>, average?: number): RunningRate {
    let rate = 0, priced = 0, averaged = 0, unpriced = 0
    for (const {key, doc_count: count} of types) {
        const known = rates.get(key)
        if (known !== undefined) {
            rate += toCents(known) * count
            priced += count
        } else if (average !== undefined) {
            rate += toCents(average) * count
            averaged += count
        } else {
            unpriced += count
        }
    }
    const count = priced + averaged + unpriced
    return {count, rate: priced + averaged > 0 ? toCents(rate) : null, averaged, unpriced}
}

/** runningRate over each owner's desktops at that owner's rates, so the total is the sum of the rates the Sessions list shows. */
export function runningRateByOwner(owners: Bucket[], costs: Map<string, DesktopCosts>, average?: number): RunningRate {
    const total: RunningRate = {count: 0, rate: null, averaged: 0, unpriced: 0}
    for (const owner of owners) {
        // Windows and Linux desktops of one size have their own rates
        const sizes = (owner.types?.buckets ?? []).flatMap(type => (type.os?.buckets ?? []).map(os => ({key: rateKey(type.key, os.key), doc_count: os.doc_count})))
        const own = costs.get(owner.key)
        const rates = new Map((owner.types?.buckets ?? []).flatMap(type => (type.os?.buckets ?? []).flatMap(os => {
            const rate = desktopRate(own, {instance_type: type.key, base_os: os.key})
            return rate === undefined ? [] : [[rateKey(type.key, os.key), rate] as const]
        })))
        const part = runningRate(sizes, rates, average)
        total.count += part.count
        total.averaged += part.averaged
        total.unpriced += part.unpriced
        if (part.rate !== null) total.rate = toCents((total.rate ?? 0) + part.rate)
    }
    return total
}

interface Money {
    currency: string
    monthToDate: number | null
    // the last day Cost Explorer has billed; later days in the month are estimates
    billedThrough?: string
    estimate: boolean
    average?: number
}

const DESKTOP_COSTS_HREF = '#/reporting/desktops?period=this_month'

const shortDate = (day: string) => new Date(`${day}T00:00:00`).toLocaleDateString('en-US', {month: 'short', day: 'numeric'})

/** Month to date and the month's average rate from the reporting insights. */
function useDesktopMoney(reloadKey: number): Money | 'loading' | 'unavailable' {
    const [money, setMoney] = useState<Money | 'loading' | 'unavailable'>('loading')
    useEffect(() => {
        let current = true
        const insights = AppContext.get().reporting().getInsights({period: 'this_month'})
        insights.then((report: ReportingInsights) => {
            if (!current) return
            const cost = report.desktops?.cost == null ? null : Number(report.desktops.cost)
            const hours = Number(report.desktops?.hours)
            setMoney({
                currency: report.currency || 'USD',
                monthToDate: cost,
                billedThrough: report.billed_through ?? undefined,
                estimate: !!report.fallback_estimate,
                average: cost && hours > 0 ? cost / hours : undefined
            })
        }).catch(error => {
            console.error(error)
            if (current) setMoney('unavailable')
        })
        return () => {
            current = false
        }
    }, [reloadKey])
    return money
}

function MoneyFigures({money, running, rates}: {money: Money | 'loading' | 'unavailable', running?: Bucket[], rates?: Map<string, DesktopCosts>}) {
    if (money === 'loading' || running === undefined || rates === undefined) {
        return <dl className="vd-hero__money" aria-busy="true">
            <div><dt>Running now</dt><dd className="mono vd-hero__pending">–</dd></div>
            <div><dt>Month to date</dt><dd className="mono vd-hero__pending">–</dd></div>
        </dl>
    }
    if (money === 'unavailable') {
        return <dl className="vd-hero__money">
            <div><dt>Desktop cost</dt><dd className="vd-hero__note">Unavailable: the cost report could not be read. <Link href={DESKTOP_COSTS_HREF}>Desktop costs</Link></dd></div>
        </dl>
    }
    const now = runningRateByOwner(running, rates, money.average)
    const rateNote = now.count === 0 ? 'No desktop running'
        : now.rate === null ? `${now.count} running, no price`
        : `${now.count} running${now.averaged ? ` · ${now.averaged} at the month's average rate` : ''}${now.unpriced ? ` · ${now.unpriced} unpriced` : ''}`
    const monthNote = money.estimate ? 'Estimate: no bill for this month yet'
        : money.billedThrough ? `Billed through ${shortDate(money.billedThrough)}, then estimated` : 'This month so far'
    return <dl className="vd-hero__money">
        <div>
            <dt>Running now</dt>
            <dd className="mono vd-hero__figure">{now.rate === null ? '—' : `${now.averaged || now.unpriced ? '≈ ' : ''}${formatMoney(now.rate, money.currency)}/h`}</dd>
            <dd className="vd-hero__note">{rateNote}</dd>
        </div>
        <div>
            <dt>Month to date</dt>
            <dd className="mono vd-hero__figure">
                {money.monthToDate === null ? '—' : <a className="vd-hero__money-link" href={DESKTOP_COSTS_HREF}>{money.estimate ? '≈ ' : ''}{formatMoney(money.monthToDate, money.currency)}</a>}
            </dd>
            <dd className="vd-hero__note">{money.monthToDate === null ? 'No desktop cost recorded yet' : monthNote}</dd>
        </div>
    </dl>
}

/** Session counts from the session index: the state hero with what desktops cost, then one bar list per breakdown. */
export function DesktopOverview({indexName, reloadKey, onRefresh}: {indexName: string, reloadKey: number, onRefresh: () => void}) {
    const [aggs, setAggs] = useState<Record<string, Terms>>()
    const [status, setStatus] = useState<'loading' | 'finished' | 'error'>('loading')
    const [retries, setRetries] = useState(0)
    const [ownerRates, setOwnerRates] = useState<Map<string, DesktopCosts>>()
    const money = useDesktopMoney(reloadKey)
    useEffect(() => {
        let current = true
        setStatus('loading')
        AppContext.get().client().analytics().queryOpenSearch({
            data: {index: indexName, body: {size: 0, aggs: AGGREGATIONS}}
        }).then(result => {
            if (!current) return
            setAggs((result.data?.aggregations as any) ?? {})
            setStatus('finished')
        }).catch(error => {
            console.error(error)
            if (current) setStatus('error')
        })
        return () => {
            current = false
        }
    }, [indexName, reloadKey, retries])

    const runningOwners = aggs?.running?.owners?.buckets ?? []
    // a string, so the prices are read again only when who runs what changes
    const desktopsKey = JSON.stringify(runningOwners.flatMap(owner => (owner.types?.buckets ?? []).flatMap(type =>
        (type.os?.buckets ?? []).map(os => ({owner: owner.key, instance_type: type.key, base_os: os.key})))))
    useEffect(() => {
        if (status !== 'finished') return
        let current = true
        readRatesForOwners(JSON.parse(desktopsKey)).then(costs => {
            if (current) setOwnerRates(costs)
        })
        return () => {
            current = false
        }
    }, [status, desktopsKey])

    const refresh = <Button variant="icon" iconName="refresh" ariaLabel="Refresh" onClick={onRefresh}/>
    if (status === 'error') {
        return <Alert type="error" header="Session counts are unavailable" action={<Button onClick={() => setRetries(count => count + 1)}>Retry</Button>}>
            The analytics service returned an error. <Link href={sessionsHref()}>Sessions</Link> still lists every desktop.
        </Alert>
    }
    const loaded = status === 'finished'
    const stateCounts = new Map((aggs?.state?.buckets ?? []).map(bucket => [bucket.key, bucket.doc_count]))
    const total = [...stateCounts.values()].reduce((sum, count) => sum + count, 0)
    const segments: StatusSegment[] = STATE_GROUPS.map(group => ({
        label: group.label,
        tone: group.tone,
        hatch: group.hatch,
        count: group.states.reduce((sum, state) => sum + (stateCounts.get(state) ?? 0), 0),
        href: sessionsHref({state: group.states.join(',')})
    }))
    return <div className="vd-overview" aria-busy={!loaded}>
        <section className="vd-hero" aria-labelledby="vd-hero-title">
            <div className="vd-hero__top">
                <h2 id="vd-hero-title" className="vd-hero__title">
                    <a className="vd-hero__total mono" href={sessionsHref()}>{loaded ? total.toLocaleString('en-US') : '–'}</a>{' '}
                    <span className="vd-hero__unit">{total === 1 ? 'desktop session' : 'desktop sessions'}</span>
                </h2>
                <MoneyFigures money={money} running={loaded ? runningOwners : undefined} rates={ownerRates}/>
                <div className="vd-hero__refresh">{refresh}</div>
            </div>
            {loaded
                ? <StackedStatusBar ariaLabel="Session state" segments={segments} empty="No desktop sessions are recorded yet."/>
                : <div className="vd-hero__track-placeholder" aria-hidden="true"/>}
        </section>
        <div className="vd-overview__breakdowns">
            {BREAKDOWNS.map(spec => {
                const terms = aggs?.[spec.agg]
                const items: BarListItem[] = (terms?.buckets ?? []).map(bucket => ({key: bucket.key, label: spec.label?.(bucket) ?? bucket.key, count: bucket.doc_count}))
                return <Container key={spec.agg} className={`vd-overview__panel vd-overview__panel--${spec.agg}`} header={<Header variant="h2">{spec.title}</Header>}>
                    {loaded ? <BarList ariaLabel={spec.title} items={items} mono={spec.agg === 'instance_type'} otherCount={terms?.sum_other_doc_count ?? 0}
                                       limit={12} href={key => sessionsHref(spec.filter(key))}/> : <p className="vd-overview__loading">Loading</p>}
                </Container>
            })}
        </div>
    </div>
}

class VirtualDesktopDashboard extends Component<VirtualDesktopDashboardProps, VirtualDesktopDashboardState> {

    constructor(props: VirtualDesktopDashboardProps) {
        super(props)
        this.state = {settingsFailed: false, reloadKey: 0}
    }

    componentDidMount() {
        this.loadSettings()
    }

    loadSettings() {
        this.setState({settingsFailed: false})
        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            this.setState({indexName: settings?.opensearch?.dcv_session?.alias ?? ''})
        }).catch(error => {
            console.error(error)
            this.setState({settingsFailed: true})
        })
    }

    reload() {
        if (this.state.settingsFailed) {
            this.loadSettings()
        }
        this.setState(state => ({reloadKey: state.reloadKey + 1}))
    }

    render() {
        return (<IdeaAppLayout
            ideaPageId={this.props.ideaPageId}
            onPageChange={this.props.onPageChange}
            sideNavHeader={this.props.sideNavHeader}
            sideNavItems={this.props.sideNavItems}
            onSideNavChange={this.props.onSideNavChange}
            onFlashbarChange={this.props.onFlashbarChange}
            flashbarItems={this.props.flashbarItems}
            breadcrumbItems={[
                {
                    text: 'IDEA',
                    href: '#/'
                },
                {
                    text: 'Virtual Desktop',
                    href: '#/virtual-desktop/dashboard'
                },
                {
                    text: 'Dashboard',
                    href: ''
                }
            ]}
            contentType={"default"}
            content={<>
                {/* no header: the shell's h1 and the Overview tab already name the page */}
                {this.state.settingsFailed
                    ? <Alert type="error" action={<Button onClick={() => this.loadSettings()}>Retry</Button>}>The desktop settings could not be loaded, so there is no session index to read.</Alert>
                    : this.state.indexName !== undefined && <DesktopOverview indexName={this.state.indexName} reloadKey={this.state.reloadKey} onRefresh={() => this.reload()}/>}
            </>}
        />)
    }
}

export default withRouter(VirtualDesktopDashboard)
