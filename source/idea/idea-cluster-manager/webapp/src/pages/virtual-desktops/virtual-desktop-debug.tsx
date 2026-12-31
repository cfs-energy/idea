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

import React, {Component} from "react";

import {Alert, Button, ExpandableSection, SegmentedControl, StatusIndicator, Table, TableProps, formatBytes} from "../../ui";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import JsonTree from "./components/json-tree";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import "./desktops.css";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import VirtualDesktopDCVClient from "../../client/virtual-desktop-dcv-client";
import {VirtualDesktopOrphanInstance} from "../../client/data-model";
import {clusterDateTime} from "./cluster-time";

export interface VirtualDesktopDebugProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

type Load = 'loading' | 'failed' | 'ready'

export interface VirtualDesktopDebugState {
    vdHostHealth: any
    vdSessionHealth: any
    vdHostHealthStatus: Load
    vdSessionHealthStatus: Load
    vdHostHealthFirstPageOnly: boolean
    vdSessionHealthFirstPageOnly: boolean
    orphans: VirtualDesktopOrphanInstance[]
    orphansStatus: Load
    checkedAt?: Date
    tab: string
}

// the broker answers servers as a list and sessions keyed by id; either way, a list
export const records = (value: unknown): any[] => Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : []

const sentence = (value?: string) => {
    const text = (value ?? '').replace(/_/g, ' ').toLowerCase()
    return text.charAt(0).toUpperCase() + text.slice(1)
}
const when = (value?: string) => value ? <span className="mono">{clusterDateTime(value)}</span> : <span className="vd-quiet">—</span>
const dash = <span className="vd-quiet">—</span>
const mono = (value?: string | number | null) => value === undefined || value === null || value === '' ? dash : <span className="mono">{value}</span>

// figures the broker may leave out for every host: such a column is dropped rather than a column of dashes
const HOST_FIGURES: {id: string, label: string, read: (host: any) => unknown}[] = [
    {id: 'instance', label: 'instance', read: host => host.host?.aws?.ec2_instance_type || host.host?.aws?.ec2_instance_id},
    {id: 'load', label: 'load', read: host => host.host?.cpu_load_average?.one_minute ?? undefined},
    {id: 'memory', label: 'memory', read: host => host.host?.memory?.total_bytes},
]

// the broker's OS name (amazonlinux2023, or "Amazon Linux" with a version) in the words cards use
const osName = (host: any) => {
    const name = host.host?.os?.name
    if (!name) return ''
    const title = Utils.getOsTitle(name)
    return title !== 'Unknown' ? title : `${name}${host.host.os.version ? ` ${host.host.os.version}` : ''}`
}

// ip-10-0-1-2.us-west-2.compute.internal reads as ip-10-0-1-2: the rest is the same on every host (full name in the title)
export const shortHost = (hostname?: string) => hostname?.split('.')[0]
export const hostAvailable = (host: any) => String(host?.availability ?? '').toUpperCase() === 'AVAILABLE'

function Raw({value, label}: {value: unknown, label: string}) {
    return <ExpandableSection headerText={`Raw broker response (${label})`} variant="footer">
        <JsonTree value={value} ariaLabel="Broker response"/>
    </ExpandableSection>
}

class VirtualDesktopDebug extends Component<VirtualDesktopDebugProps, VirtualDesktopDebugState> {

    constructor(props: VirtualDesktopDebugProps) {
        super(props);
        this.state = {
            vdHostHealthStatus: 'loading',
            vdSessionHealthStatus: 'loading',
            vdHostHealth: {},
            vdSessionHealth: {},
            vdHostHealthFirstPageOnly: false,
            vdSessionHealthFirstPageOnly: false,
            orphans: [],
            orphansStatus: 'loading',
            tab: 'hosts'
        }
    }

    getVirtualDesktopDCVClient(): VirtualDesktopDCVClient {
        return AppContext.get().client().virtualDesktopDCV()
    }

    loadSessionHealth() {
        this.setState({vdSessionHealthStatus: 'loading'}, () => {
            this.getVirtualDesktopDCVClient().describeSessions({}).then(response => {
                const health = {...response.response}
                const firstPageOnly = !!health?.next_token
                delete health.request_id
                delete health.next_token
                this.setState({vdSessionHealth: health, vdSessionHealthFirstPageOnly: firstPageOnly, vdSessionHealthStatus: 'ready'})
            }).catch(() => this.setState({vdSessionHealthStatus: 'failed'}))
        })
    }

    loadServerHealth() {
        this.setState({vdHostHealthStatus: 'loading'}, () => {
            this.getVirtualDesktopDCVClient().describeServers({}).then(response => {
                const health = {...response.response}
                const firstPageOnly = !!health?.next_token
                delete health.request_id
                delete health.next_token
                this.setState({vdHostHealth: health, vdHostHealthFirstPageOnly: firstPageOnly, vdHostHealthStatus: 'ready'})
            }).catch(() => this.setState({vdHostHealthStatus: 'failed'}))
        })
    }

    loadOrphans() {
        this.setState({orphansStatus: 'loading'}, () => {
            AppContext.get().client().virtualDesktopAdmin().listOrphanInstances().then(response => {
                this.setState({orphans: response.listing ?? [], orphansStatus: 'ready'})
            }).catch(() => this.setState({orphansStatus: 'failed'}))
        })
    }

    loadHealth() {
        this.setState({checkedAt: new Date()})
        this.loadServerHealth()
        this.loadSessionHealth()
        this.loadOrphans()
    }

    componentDidMount() {
        this.loadHealth()
    }

    failed(what: string, retry: () => void) {
        return <Alert type="error" action={<Button onClick={retry}>Try again</Button>}>{what}</Alert>
    }

    buildHosts() {
        if (this.state.vdHostHealthStatus === 'failed') return this.failed('Could not reach the broker.', () => this.loadServerHealth())
        const hosts = records(this.state.vdHostHealth?.servers)
            .sort((a, b) => Number(hostAvailable(a)) - Number(hostAvailable(b)) || String(a.hostname ?? a.ip).localeCompare(String(b.hostname ?? b.ip)))
        // a column no host reports is left out, and said once under the table
        const unreported = hosts.length ? HOST_FIGURES.filter(figure => hosts.every(host => !figure.read(host))) : []
        return <div className="vd-diag__panel">
            {this.state.vdHostHealthFirstPageOnly && <p className="vd-diag__note">Showing the first page only.</p>}
            <Table variant="embedded" loading={this.state.vdHostHealthStatus === 'loading'} loadingText="Asking the broker" items={hosts}
                trackBy={host => String(host.id ?? host.ip)} empty="The broker has no hosts registered."
                columnDefinitions={([
                    {id: 'host', header: 'Host', isRowHeader: true, cell: host => <span className="vd-diag__stack">
                        <span className="mono" title={host.hostname}>{shortHost(host.hostname) || host.ip || '—'}</span>
                        {host.hostname && host.ip && <span className="mono vd-quiet">{host.ip}</span>}
                    </span>},
                    {id: 'availability', header: 'Availability', cardSpan: 'full', cell: host => hostAvailable(host)
                        ? <StatusIndicator type="success">Available</StatusIndicator>
                        : <span className="vd-diag__stack"><StatusIndicator type="error">{sentence(host.availability) || 'Unknown'}</StatusIndicator>
                            {host.unavailability_reason && <span className="vd-quiet">{sentence(host.unavailability_reason)}</span>}</span>},
                    {id: 'sessions', header: 'Sessions', align: 'end', cell: host => (host.virtual_session_count ?? 0) + (host.console_session_count ?? 0)},
                    {id: 'os', cardHidden: true, header: 'Operating system', minWidth: 172, cell: host => osName(host) || dash},
                    {id: 'instance', header: 'Instance', cell: host => <span className="vd-diag__stack">
                        {mono(host.host?.aws?.ec2_instance_type)}
                        {host.host?.aws?.ec2_instance_id && <span className="mono vd-quiet">{host.host.aws.ec2_instance_id}</span>}
                    </span>},
                    {id: 'load', header: 'Load 1m', align: 'end', minWidth: 104, cell: host => mono(host.host?.cpu_load_average?.one_minute)},
                    {id: 'memory', cardHidden: true, header: 'Memory used', align: 'end', minWidth: 132, cell: host => host.host?.memory?.total_bytes
                        ? <span className="mono">{formatBytes(host.host.memory.used_bytes)} of {formatBytes(host.host.memory.total_bytes)}</span> : dash},
                    {id: 'dcv', header: 'DCV / agent', minWidth: 132, cell: host => <span className="vd-diag__stack">{mono(host.version)}<span className="vd-quiet">{mono(host.session_manager_agent_version)}</span></span>}
                ] as TableProps.ColumnDefinition<any>[]).filter(column => !unreported.some(figure => figure.id === column.id))}/>
            {unreported.length > 0 && <p className="vd-diag__note">{sentence(unreported.map(figure => figure.label).join(' and '))} {unreported.length === 1 ? "isn't" : "aren't"} reported by these hosts.</p>}
            {this.state.vdHostHealthStatus === 'ready' && <Raw value={this.state.vdHostHealth} label="hosts"/>}
        </div>
    }

    buildSessions() {
        if (this.state.vdSessionHealthStatus === 'failed') return this.failed('Could not reach the broker.', () => this.loadSessionHealth())
        const sessions = records(this.state.vdSessionHealth?.sessions)
        return <div className="vd-diag__panel">
            {this.state.vdSessionHealthFirstPageOnly && <p className="vd-diag__note">Showing the first page only.</p>}
            <Table variant="embedded" loading={this.state.vdSessionHealthStatus === 'loading'} loadingText="Asking the broker" items={sessions}
                trackBy={session => String(session.id)} empty="The broker has no sessions."
                columnDefinitions={[
                    {id: 'name', header: 'Session', isRowHeader: true, cell: session => <span className="vd-diag__stack">
                        <span>{session.name || '—'}</span><span className="vd-quiet">{session.owner}</span>
                    </span>},
                    {id: 'state', header: 'State', cardSpan: 'full', cell: session => <span className="vd-diag__stack">
                        <StatusIndicator type={session.state === 'READY' ? 'success' : session.state === 'DELETED' || session.state === 'ERROR' ? 'error' : 'in-progress'}>{sentence(session.state) || 'Unknown'}</StatusIndicator>
                        {session.state_reason && <span className="vd-quiet">{session.state_reason}</span>}
                    </span>},
                    {id: 'host', header: 'Host', cell: session => <span className="mono" title={session.server?.hostname}>{shortHost(session.server?.hostname) || session.server?.ip || '—'}</span>},
                    {id: 'type', cardHidden: true, header: 'Type', cell: session => sentence(session.type) || dash},
                    {id: 'connections', header: 'Connections', align: 'end', cell: session => session.num_of_connections ?? 0},
                    {id: 'created', cardHidden: true, header: 'Created', cell: session => when(session.creation_time)},
                    {id: 'disconnected', header: 'Last disconnected', cell: session => when(session.last_disconnection_time)},
                    {id: 'id', cardHidden: true, header: 'DCV session ID', cell: session => mono(session.id)}
                ]}/>
            {this.state.vdSessionHealthStatus === 'ready' && <Raw value={this.state.vdSessionHealth} label="sessions"/>}
        </div>
    }

    buildOrphans() {
        if (this.state.orphansStatus === 'failed') return this.failed('Could not read these instances.', () => this.loadOrphans())
        return <div className="vd-diag__panel">
            <p className="vd-diag__note">Instances tagged as desktops of this cluster with no desktop in the portal, so nobody can stop them from there. They may hold data. Nothing here changes them.</p>
            <Table variant="embedded" loading={this.state.orphansStatus === 'loading'} loadingText="Reading instances" items={this.state.orphans}
                empty="None. Every desktop instance has a desktop."
                columnDefinitions={[
                    {id: 'instance_id', header: 'Instance', isRowHeader: true, cell: row => mono(row.instance_id)},
                    {id: 'name', header: 'Name', cell: row => row.name ?? dash},
                    {id: 'instance_type', header: 'Type', cell: row => mono(row.instance_type)},
                    {id: 'state', header: 'State', cell: row => row.state ? sentence(row.state) : dash},
                    {id: 'launched_on', header: 'Launched', cell: row => when(row.launched_on)}
                ]}/>
        </div>
    }

    /** One line that says what is wrong, before any table. */
    buildSummary() {
        const {vdHostHealthStatus: hostStatus, vdSessionHealthStatus: sessionStatus, orphansStatus} = this.state
        const hosts = records(this.state.vdHostHealth?.servers)
        const down = hosts.filter(host => !hostAvailable(host)).length
        const sessions = records(this.state.vdSessionHealth?.sessions).length
        const item = (tone: 'ok' | 'warn' | 'danger' | 'muted', text: React.ReactNode) => <li className="vd-diag__check"><span className={`vd-diag__dot ui-tone--${tone}`} aria-hidden="true"/><span>{text}</span></li>
        const loading = (status: Load) => status === 'loading'
        // sessions on a broker that has no hosts are a fault: nothing is serving them
        const orphanedSessions = hostStatus === 'ready' && sessionStatus === 'ready' && hosts.length === 0 && sessions > 0
        // the fault line sits under the checks it explains, in the same cell, not across the bar from them
        return <div className="vd-diag__lead"><ul className="vd-diag__summary" aria-label="Broker summary">
            {loading(hostStatus) ? item('muted', 'Reading hosts') : hostStatus === 'failed' ? item('danger', 'Broker unreachable')
                : item(down ? 'danger' : hosts.length ? 'ok' : 'warn', <><span className="mono">{hosts.length}</span>{' '}{hosts.length === 1 ? 'host' : 'hosts'}{down ? <>, <span className="mono">{down}</span>{' '}unavailable</> : hosts.length ? ', all available' : ''}</>)}
            {loading(sessionStatus) ? item('muted', 'Reading sessions') : sessionStatus === 'failed' ? item('danger', 'Sessions unreadable')
                : item(orphanedSessions ? 'warn' : 'ok', <><span className="mono">{sessions}</span>{' '}{sessions === 1 ? 'session' : 'sessions'} on the broker</>)}
            {loading(orphansStatus) ? item('muted', 'Reading instances') : orphansStatus === 'failed' ? item('danger', 'Instances unreadable')
                : item(this.state.orphans.length ? 'warn' : 'ok', <><span className="mono">{this.state.orphans.length}</span>{' '}{this.state.orphans.length === 1 ? 'instance' : 'instances'} without a desktop</>)}
        </ul>
        {orphanedSessions && <p className="vd-diag__note">Sessions with no hosts: the DCV agents are not reporting.</p>}</div>
    }

    render() {
        const checked = this.state.checkedAt?.toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'})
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
                    {text: 'IDEA', href: '#/'},
                    {text: 'Virtual desktops', href: '#/virtual-desktop/debug'},
                    {text: 'Diagnostics', href: ''}
                ]}
                contentType="default"
                content={<div className="vd-diag">
                    {/* no header: the shell's h1 and the Diagnostics tab already name the page */}
                    <div className="vd-diag__bar">
                        {this.buildSummary()}
                        <span className="vd-diag__checked">
                            {checked && <span className="vd-quiet">Checked <span className="mono">{checked}</span></span>}
                            <Button iconName="refresh" variant="icon" ariaLabel="Refresh diagnostics" onClick={() => this.loadHealth()}/>
                        </span>
                    </div>
                    {/* a view switch, not a second row of tabs under the page's own */}
                    <SegmentedControl label="Show" selectedId={this.state.tab} onChange={({detail}) => this.setState({tab: detail.selectedId})}
                        options={[{text: 'Hosts', id: 'hosts'}, {text: 'Sessions', id: 'sessions'}, {text: 'Instances', id: 'orphans'}]}/>
                    <div role="region" aria-label={this.state.tab === 'hosts' ? 'Hosts' : this.state.tab === 'sessions' ? 'Sessions' : 'Instances without a desktop'}>
                        {this.state.tab === 'hosts' ? this.buildHosts() : this.state.tab === 'sessions' ? this.buildSessions() : this.buildOrphans()}
                    </div>
                </div>}
            />
        )
    }
}

export default withRouter(VirtualDesktopDebug)
