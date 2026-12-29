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

import React, {Component, RefObject} from "react";

import IdeaListView from "../../components/list-view";
import {Link, StatusIndicator, TableProps} from "../../ui";
import {SocaComputeNode} from '../../client/data-model'
import {AppContext} from "../../common";
import {SchedulerAdminClient} from "../../client";
import Utils from "../../common/utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {displayJobId, formatDurationMinutes, JobRates, noCostHint, readJobRates, withListJobRates} from "./hpc-utils";
import {DateCell, formatColumnMoney} from "./hpc-cells";

export interface HpcNodesProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface HpcNodesState {
    nodeSelected: boolean
    // hourly rates by instance type, from recent finished jobs, for the cost-so-far estimate
    rates?: JobRates
}

type NodeStateType = 'success' | 'warning' | 'error' | 'pending' | 'stopped'
/** A node's state as an admin reads it: busy with a job, idle (paid for, doing nothing), starting, or down. */
export function nodeState(node: SocaComputeNode): {label: string, type: NodeStateType} {
    if (node.terminated) return {label: 'Terminated', type: 'stopped'}
    const states = node.states ?? []
    if (states.some(state => ['down', 'offline', 'stale', 'stale-unknown', 'unresolvable', 'unknown'].includes(state))) {
        return {label: states.includes('offline') ? 'Offline' : 'Down', type: 'error'}
    }
    if (states.some(state => ['provisioning', 'wait-provisioning', 'initializing'].includes(state))) return {label: 'Starting', type: 'pending'}
    if (states.some(state => ['job-busy', 'job-exclusive', 'busy', 'resv-exclusive'].includes(state))) return {label: 'Busy', type: 'success'}
    if (states.includes('free')) return {label: 'Idle', type: 'warning'}
    return {label: '\u2013', type: 'pending'}
}

const nodeSpot = (node: SocaComputeNode) => node.spot || node.lifecycle === 'spot'

/** Seconds since the node launched, to its termination once it has one. */
export function nodeUptimeSeconds(node: SocaComputeNode, now: Date = new Date()): number | null {
    const start = node.launch_time ? Date.parse(node.launch_time) : NaN
    const end = node.terminated && node.termination_time ? Date.parse(node.termination_time) : now.getTime()
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null
}

/** What a node has cost since it launched: its uptime x its type's hourly rate. Null without a rate. */
export function nodeCostSoFar(node: SocaComputeNode, rates?: JobRates, now: Date = new Date()): number | null {
    const seconds = nodeUptimeSeconds(node, now)
    const rate = node.instance_type ? rates?.get(`${node.instance_type}|${nodeSpot(node) ? 'spot' : 'default'}`) : undefined
    return seconds == null || rate == null ? null : rate * seconds / 3600
}

const NODE_COST_HINT = 'Estimate: time since launch \u00d7 the hourly rate of this instance type'

export function nodeColumns(rates?: JobRates): TableProps.ColumnDefinition<SocaComputeNode>[] {
    return [
        {id: 'host', header: 'Host', isRowHeader: true, cell: node => <span className="mono">{node.host ?? '\u2013'}</span>},
        {id: 'state', header: 'State', cardLabel: false, cell: node => {
            const state = nodeState(node)
            return state.label === '\u2013' ? <span className="hpc-cost-none">{'\u2013'}</span> : <StatusIndicator type={state.type}>{state.label}</StatusIndicator>
        }},
        // a running node's job opens in Active jobs; a terminated node's job may be gone from it
        {id: 'id', header: 'Job ID', cell: node => !node.job_id ? <span className="mono hpc-cost-none">{'\u2013'}</span>
            : node.terminated ? <span className="mono">{displayJobId(node.job_id)}</span>
            : <Link href={`#/soca/active-jobs?job_id=${encodeURIComponent(node.job_id)}`}><span className="mono">{displayJobId(node.job_id)}</span></Link>},
        {id: 'instance_type', header: 'Instance type', cell: node => <span className="mono">{node.instance_type ?? '\u2013'}</span>},
        {id: 'capacity', header: 'Capacity', cell: node => nodeSpot(node) ? 'Spot' : 'On-demand'},
        {id: 'instance_id', header: 'Instance ID', cell: node => <span className="mono">{node.instance_id ?? '\u2013'}</span>, hiddenByDefault: true},
        {id: 'is_running', header: 'Running', cell: node => node.terminated ? 'No' : 'Yes', hiddenByDefault: true},
        {id: 'compute_stack', header: 'Stack name', cell: node => <span className="mono">{node.compute_stack ?? '\u2013'}</span>, hiddenByDefault: true},
        {id: 'launch-time', header: 'Launched', cell: node => <DateCell value={node.launch_time}/>, hiddenByDefault: true},
        {id: 'uptime', header: 'Uptime', align: 'end', cell: node => {
            const seconds = nodeUptimeSeconds(node)
            return <span className="mono" title={node.launch_time ? `Launched ${new Date(node.launch_time).toLocaleString()}` : undefined}>{seconds == null ? '\u2013' : formatDurationMinutes(seconds)}</span>
        }},
        {id: 'cost', header: 'Cost so far', align: 'end', cell: node => {
            const cost = nodeCostSoFar(node, rates)
            return cost == null ? <span className="mono hpc-cost-none" title={noCostHint(nodeSpot(node))}>{'\u2013'}</span>
                : <span className="mono hpc-money" title={NODE_COST_HINT}>{cost < 0.005 ? '< $0.01' : `\u2248 ${formatColumnMoney(cost)}`}</span>
        }}
    ]
}

export const NODE_TABLE_COLUMN_DEFINITIONS = nodeColumns()

/** On a phone each node is a card: host, its state across the card, then its job (labelled), type, capacity and cost. */
export const NODE_CARD_COLUMNS = ['host', '', 'state', 'id', 'instance_type', 'capacity', 'uptime', 'cost']

class HpcNodes extends Component<HpcNodesProps, HpcNodesState> {

    listing: RefObject<IdeaListView | null>

    constructor(props: HpcNodesProps) {
        super(props);
        this.listing = React.createRef()
        this.state = {
            nodeSelected: false
        }
    }

    componentDidMount() {
        // rates from the last month of finished jobs, as on Active jobs; a type with none takes its list price
        this.schedulerAdmin().listCompletedJobs({
            filters: [],
            paginator: {start: 0, page_size: 200},
            sort_by: {key: 'queue_time', order: 'desc'},
            date_range: {key: 'queue_time', start: new Date(Date.now() - 31 * 86400e3).toISOString(), end: new Date().toISOString()}
        }).then(result => readJobRates(result.listing ?? [])).catch(() => new Map() as JobRates).then(rates => this.setState({rates}, this.fillRates))
    }

    private listedNodes: SocaComputeNode[] = []

    fillRates = () => {
        const rates = this.state.rates
        if (!rates) return
        withListJobRates(rates, this.listedNodes.map(node => ({instance_type: node.instance_type, spot: !!nodeSpot(node)}))).then(filled => {
            if (filled !== rates) this.setState(state => state.rates === rates ? {rates: filled} : null)
        }).catch(() => undefined)
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    isSelected(): boolean {
        return this.state.nodeSelected
    }

    getSelected(): SocaComputeNode | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                preferencesKey={'hpc-nodes'}
                showPreferences={true}
                title="Nodes"
                description="Compute instances launched for jobs."
                empty="No compute nodes in this range. Nodes appear here while jobs run."
                // nothing acts on a node from here, so rows are not selectable
                cardColumns={NODE_CARD_COLUMNS}
                showPaginator={true}
                showFilters={true}
                showDateRange={true}
                dateRange={{
                    type: 'relative',
                    amount: 1,
                    unit: "month"
                }}
                onDateRange={(dateRange) => {
                    return {
                        key: 'launch_time',
                        start: dateRange.start,
                        end: dateRange.end
                    }
                }}
                filters={[
                    {
                        key: 'any'
                    }
                ]}
                onFilter={(filters) => {
                    const filterString = Utils.asString(filters[0].value).trim()
                    if (Utils.isEmpty(filterString)) {
                        return []
                    } else if (Utils.isPositiveInteger(filterString)) {
                        return [
                            {
                                key: 'job_id',
                                value: filterString
                            }
                        ]
                    } else if (filterString.includes(',')) {
                        const jobIds = filterString.split(',')
                        return [
                            {
                                key: 'job_id',
                                value: jobIds.map(jobId => jobId.trim().toLowerCase())
                            }
                        ]
                    } else {
                        return [
                            {
                                key: '$all',
                                value: filterString
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        nodeSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        nodeSelected: true
                    }, () => {
                    })
                }}
                onFetchRecords={() => {
                    return this.schedulerAdmin().listNodes({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator(),
                        date_range: this.getListing().getDateRange()
                    }).then(result => {
                        this.listedNodes = result.listing ?? []
                        this.fillRates()
                        return result
                    })
                }}
                columnDefinitions={nodeColumns(this.state.rates)}
                // cost stays in view at the right edge while a narrow table scrolls
                stickyColumns={{last: 1}}
            />
        )
    }

    render() {
        return (
            <IdeaAppLayout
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
                        text: 'Manage jobs',
                        href: '#/soca/active-jobs'
                    },
                    {
                        text: 'Nodes',
                        href: ''
                    }
                ]}
                content={
                    this.buildListing()
                }/>
        )
    }
}

export default withRouter(HpcNodes)
