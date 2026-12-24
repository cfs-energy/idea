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

import {hasContainerControlPlane, moduleTitle} from './cluster-services';
import React, {Component} from "react";

import {Alert, Button, Header, Link, Popover, SpaceBetween, StatusIndicator, Table, CollectionPreferences, sentenceCase} from "../../ui";
import {readPreferences, savePreferences} from "../reporting/insights-table";
import './admin.css';
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import {ClusterSettingsClient} from "../../client";
import {GetModuleInfoResult} from "../../client/data-model";
import IdeaException from "../../common/exceptions";
import {Constants} from "../../common/constants";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";

/** the distinct versions of the modules that report one */
export const versions = (modules: any[]): string[] => Array.from(new Set(modules.map(module => module.version).filter((version: any) => !Utils.isEmpty(version))))

export interface ClusterStatusProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

// the default host columns fit one desktop row; the rest are a preference away
const HOST_COLUMNS: Array<[string, string, boolean]> = [
    ['instance-name', 'Instance name', true], ['instance-state', 'State', true], ['instance-type', 'Instance type', true], ['availability-zone', 'Zone', true],
    ['private-ip', 'Private IP', true], ['connect', 'Connect', true], ['module-id', 'Module ID', false], ['node-type', 'Node type', false],
    ['module-version', 'Version', false], ['public-ip', 'Public IP', false],
]
const HOST_PREFERENCES = 'cluster-status.hosts.columns'

export interface ClusterStatusState {
    hostColumns: Array<{id: string, visible: boolean}>
    instances: any
    instances_loading: boolean

    hostsLoaded: boolean
    containerControlPlane: boolean
    modules: any
    modules_loading: boolean
    modulesFailed: boolean
    hostsFailed: boolean
    // one GetModuleInfo per app module: its answer is both the API health check and the running version
    probes: Record<string, Probe>

    // Sorting state for modules table
    modulesSortingColumn: string
    modulesSortingDescending: boolean

    // Sorting state for instances table
    instancesSortingColumn: string
    instancesSortingDescending: boolean
}

function getModuleInfo(module: string): Promise<GetModuleInfoResult> {
    if (module === Constants.MODULE_SCHEDULER) {
        return AppContext.get().client().scheduler().getModuleInfo().then(result => {
            return result
        })
    } else if (module === Constants.MODULE_CLUSTER_MANAGER) {
        return AppContext.get().client().clusterSettings().getModuleInfo().then(result => {
            return result
        })
    } else if (module === Constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER) {
        return AppContext.get().client().virtualDesktop().getModuleInfo().then(result => {
            return result
        })
    }
    return Promise.reject(new IdeaException({
        errorCode: 'MODULE_NOT_FOUND',
        message: `Module not supported: ${module}`
    }))
}

type Probe = {state: 'loading' | 'healthy' | 'failed'; version?: string}

const MODULE_TYPES: Record<string, [string, string]> = {
    [Constants.MODULE_TYPE_CONFIG]: ['Config', 'Exists only as settings in the cluster configuration table.'],
    [Constants.MODULE_TYPE_STACK]: ['Stack', 'Provisions AWS resources and has no API of its own.'],
    [Constants.MODULE_TYPE_APP]: ['App', 'Provisions AWS resources and serves an API and web pages.'],
};
const NODE_TYPES: Record<string, [string, string]> = {
    [Constants.NODE_TYPE_APP]: ['App', 'Serves IDEA APIs and related functions.'],
    [Constants.NODE_TYPE_INFRA]: ['Infra', 'Supports a module with infrastructure, such as a directory or bastion.'],
};
const DASH = <span className="admin-muted">—</span>;
/** A category, not a state: plain text, its meaning one click away. */
function Category({entry}: {entry?: [string, string]}) {
    if (!entry) return DASH;
    return <Popover dismissAriaLabel="Close" header={entry[0]} content={entry[1]} triggerType="text" dismissButton={false}><span className="admin-category">{entry[0]}</span></Popover>;
}
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

class ClusterStatus extends Component<ClusterStatusProps, ClusterStatusState> {
    constructor(props: ClusterStatusProps) {
        super(props);
        this.state = {
            hostColumns: readPreferences(HOST_PREFERENCES, HOST_COLUMNS.map(([id, , visible]) => ({id, visible}))),
            hostsLoaded: false,
            containerControlPlane: false,
            instances: [],
            instances_loading: true,
            modules: [],
            modules_loading: true,
            modulesFailed: false,
            hostsFailed: false,
            probes: {},
            modulesSortingColumn: 'type',
            modulesSortingDescending: false,
            instancesSortingColumn: 'instance_name',
            instancesSortingDescending: false
        }
    }

    getClusterSettingsClient(): ClusterSettingsClient {
        return AppContext.get().client().clusterSettings()
    }

    private probeTimer?: ReturnType<typeof setInterval>
    private unmounted = false

    componentWillUnmount() {
        this.unmounted = true
        clearInterval(this.probeTimer)
    }

    probe(modules: string[]) {
        const fresh = modules.filter(module => module && !(module in this.state.probes))
        if (!fresh.length) return
        this.setState(state => ({probes: {...state.probes, ...Object.fromEntries(fresh.map(module => [module, {state: 'loading'} as Probe]))}}))
        fresh.forEach(module => this.check(module))
    }

    check(module: string) {
        getModuleInfo(module).then(result => {
            if (!this.unmounted) this.setState(state => ({probes: {...state.probes, [module]: {state: 'healthy', version: result.module?.module_version}}}))
        }).catch(() => {
            if (!this.unmounted) this.setState(state => ({probes: {...state.probes, [module]: {state: 'failed', version: state.probes[module]?.version}}}))
        })
    }

    componentDidMount() {
        this.probeTimer = setInterval(() => Object.keys(this.state.probes).forEach(module => this.check(module)), 60000)
        hasContainerControlPlane().then(containerControlPlane => this.setState({containerControlPlane})).catch(() => {});
        this.loadClusterHosts()
        this.loadClusterModules()
    }

    loadClusterModules() {
        this.setState({
            modules_loading: true,
            modulesFailed: false
        }, () => {
            let modules: any = []
            this.getClusterSettingsClient().listClusterModules({}).then(result => {
                result.listing?.forEach(module => {
                    modules.push(module)
                })
                modules.sort((m1: any, m2: any) => m1.deployment_priority - m2.deployment_priority)

                // Apply initial sorting
                modules = this.sortModules(
                    modules,
                    this.state.modulesSortingColumn,
                    this.state.modulesSortingDescending
                );
                this.probe(modules.filter((module: any) => module.type === Constants.MODULE_TYPE_APP && module.status === 'deployed').map((module: any) => module.name))
            }).catch(error => {
                console.error("Error loading cluster modules:", error);
                this.setState({modulesFailed: true})
            }).finally(() => {
                this.setState({
                    modules: modules,
                    modules_loading: false
                })
            })
        })
    }

    loadClusterHosts() {
        this.setState({
            instances_loading: true,
            hostsFailed: false
        }, () => {
            const awsRegion = AppContext.get().auth().getAwsRegion()
            const instances: any = []
            this.getClusterSettingsClient().listClusterHosts({}).then(result => {

                result.listing?.forEach((host: any) => {

                    let instance: any = {}
                    host.Tags?.forEach((tag: any) => {
                        switch (tag.Key) {
                            case 'idea:ModuleName':
                                instance.module_name = tag.Value
                                break
                            case 'idea:ModuleVersion':
                                instance.module_version = tag.Value
                                break
                            case 'idea:ClusterName':
                                instance.cluster_name = tag.Value
                                break
                            case 'idea:ModuleId':
                                instance.module_id = tag.Value
                                break
                            case 'idea:NodeType':
                                instance.node_type = tag.Value
                                break
                            case 'Name':
                                instance.instance_name = tag.Value
                                break
                        }
                    })

                    instance.instance_id = host.InstanceId
                    instance.instance_type = host.InstanceType
                    instance.instance_state = host.State.Name
                    instance.availability_zone = host.Placement.AvailabilityZone
                    instance.subnet_id = host.SubnetId
                    instance.private_ip = host.PrivateIpAddress
                    instance.public_ip = host.PublicIpAddress
                    instance.ami_id = host.ImageId
                    instance.session_manager_url = Utils.getSessionManagerConnectionUrl(
                        awsRegion,
                        host.InstanceId
                    )

                    instances.push(instance)
                })

                // Apply initial sorting
                const sortedInstances = this.sortInstances(
                    instances,
                    this.state.instancesSortingColumn,
                    this.state.instancesSortingDescending
                );

                this.probe(instances.filter((instance: any) => instance.node_type !== Constants.NODE_TYPE_INFRA).map((instance: any) => instance.module_name))
                this.setState({
                    hostsLoaded: true,
                    instances: sortedInstances,
                    instances_loading: false
                })
            }).catch(error => {
                this.setState({
                    hostsLoaded: false,
                    hostsFailed: true,
                    instances_loading: false
                });
                console.error("Error loading cluster hosts:", (error as Error)?.message ?? error);
            })
        })
    }

    health(item: any): React.ReactNode {
        if (item.type !== Constants.MODULE_TYPE_APP || item.status !== 'deployed') return DASH
        const probe = this.state.probes[item.name]
        if (!probe || probe.state === 'loading') return <StatusIndicator type="loading">Checking</StatusIndicator>
        return probe.state === 'healthy' ? <StatusIndicator type="success">Healthy</StatusIndicator> : <StatusIndicator type="error">Failed</StatusIndicator>
    }

    /** The answer first: what is deployed, what answers, what runs. */
    summary(): React.ReactNode {
        if (this.state.modules_loading || this.state.modulesFailed) return undefined
        const deployed = this.state.modules.filter((module: any) => module.status === 'deployed')
        const checked = deployed.filter((module: any) => module.type === Constants.MODULE_TYPE_APP)
        const states = checked.map((module: any) => this.state.probes[module.name]?.state ?? 'loading')
        const failed = states.filter((state: string) => state === 'failed').length
        const checking = states.filter((state: string) => state === 'loading').length
        const healthy = states.length - failed - checking
        const shared = versions(deployed)
        const parts = [
            plural(deployed.length, 'module') + ' deployed' + (shared.length === 1 ? ` on ${shared[0]}` : ''),
            checked.length ? `${healthy} healthy${failed ? `, ${failed} failing` : ''}${checking ? `, ${checking} checking` : ''}` : undefined,
            deployed.length - checked.length ? `${deployed.length - checked.length} without a health check` : undefined,
            this.state.hostsLoaded ? plural(this.state.instances.filter((instance: any) => instance.instance_state === 'running').length, 'host') + ' running' : undefined,
        ].filter(Boolean)
        return <span className={failed ? 'admin-summary admin-summary--failed' : 'admin-summary'} role="status">{parts.join(' · ')}</span>
    }

    buildModuleInfo() {
        const getModuleSetIds = (moduleName: string): string[] => AppContext.get().getClusterSettingsService().getModuleSetIds(moduleName)
        // one module set is the norm; the column earns its place only when there are several
        const moduleSets = new Set(this.state.modules.flatMap((module: any) => getModuleSetIds(module.name)))
        return (
            <SpaceBetween size="s">
                {this.state.modulesFailed && <Alert type="error">Modules could not be loaded. Use refresh to try again.</Alert>}
                <Table
                    variant="container"
                    header={<Header variant="h2" counter={this.state.modules_loading || this.state.modulesFailed ? undefined : `(${this.state.modules.length})`}
                        actions={<Button iconName="refresh" ariaLabel="Refresh modules" onClick={() => this.loadClusterModules()}/>}>
                        Modules
                    </Header>}
                    items={this.state.modules}
                    loading={this.state.modules_loading}
                    loadingText="Loading modules"
                    // a failed read is not an empty cluster: the alert above says what happened
                    empty={this.state.modulesFailed ? 'Nothing to show until modules load.' : 'No modules found.'}
                    // a phone card is the name and its state; API health joins only when a check failed, and a version only when modules differ
                    cardColumns={[
                        'module-title', 'status',
                        ...(Object.values(this.state.probes).some(probe => probe.state === 'failed') ? ['health_check'] : []),
                        ...(versions(this.state.modules).length > 1 ? ['module-version'] : []),
                    ]}
                    columnDefinitions={[
                        {id: 'module-title', header: 'Module', cell: (item: any) => moduleTitle(item.name, item.title), sortingField: 'title', isRowHeader: true},
                        {id: 'module-id', header: 'Module ID', cell: (item: any) => <span className="mono">{item.module_id}</span>, sortingField: 'module_id'},
                        {id: 'module-version', header: 'Version', width: 120, cell: (item: any) => Utils.isEmpty(item.version) ? DASH : <span className="mono">{item.version}</span>, sortingField: 'version'},
                        {id: 'module-type', header: 'Type', nowrap: true, hideBelow: 900, cell: (item: any) => <Category entry={MODULE_TYPES[item.type]}/>, sortingField: 'type'},
                        {id: 'status', header: 'Status', nowrap: true, cell: (item: any) => item.status === 'deployed' ? <StatusIndicator type="success">Deployed</StatusIndicator>
                            : item.status === 'not-deployed' ? <StatusIndicator type="stopped">Not deployed</StatusIndicator> : DASH, sortingField: 'status'},
                        {id: 'health_check', header: 'API health', nowrap: true, cell: (item: any) => this.health(item)},
                        ...(moduleSets.size > 1 ? [{id: 'module-sets', header: 'Module sets', cell: (item: any) => getModuleSetIds(item.name).join(', ') || DASH}] : []),
                    ]}
                    sortingColumn={{
                        sortingField: this.state.modulesSortingColumn
                    }}
                    sortingDescending={this.state.modulesSortingDescending}
                    onSortingChange={({detail}) => {
                        const newSortingColumn = detail.sortingColumn.sortingField as string;
                        const newSortingDescending = detail.isDescending ?? false;
                        this.setState({
                            modules: this.sortModules(this.state.modules, newSortingColumn, newSortingDescending),
                            modulesSortingColumn: newSortingColumn,
                            modulesSortingDescending: newSortingDescending
                        });
                    }}
                />
            </SpaceBetween>
        )
    }

    buildHostInfo() {
        const version = (item: any) => {
            if (item.node_type === Constants.NODE_TYPE_INFRA) return Utils.isEmpty(item.module_version) ? DASH : <span className="mono">{item.module_version}</span>
            const probe = this.state.probes[item.module_name]
            if (!probe || probe.state === 'loading') return <span className="admin-muted">…</span>
            return probe.version ? <span className="mono">{probe.version}</span> : 'Unknown'
        }
        const ip = (value: string) => Utils.isEmpty(value) ? DASH : <span className="mono">{value}</span>
        return (
            <SpaceBetween size="s">
                {this.state.hostsFailed && <Alert type="error">Hosts could not be loaded. Use refresh to try again.</Alert>}
                <Table
                    variant="container"
                    header={<Header variant="h2" counter={this.state.instances_loading || this.state.hostsFailed ? undefined : `(${this.state.instances.length})`}
                        // the column gear sits beside refresh in the title row, not on a row of its own
                        actions={<SpaceBetween direction="horizontal" size="xs"><Button iconName="refresh" ariaLabel="Refresh hosts" onClick={() => this.loadClusterHosts()}/>
                            <CollectionPreferences title="Host columns" confirmLabel="Confirm" cancelLabel="Cancel" closeAriaLabel="Close host columns"
                        preferences={{contentDisplay: this.state.hostColumns}}
                        contentDisplayPreference={{title: 'Columns', options: HOST_COLUMNS.map(([id, label]) => ({id, label}))}}
                        onConfirm={({detail}) => {const next = [...(detail.contentDisplay ?? this.state.hostColumns)]; this.setState({hostColumns: next}); savePreferences(HOST_PREFERENCES, next)}}/></SpaceBetween>}>
                        Hosts
                    </Header>}
                    items={this.state.instances}
                    loading={this.state.instances_loading}
                    loadingText="Loading hosts"
                    columnDisplay={this.state.hostColumns}
                    empty={this.state.hostsFailed ? 'Nothing to show until hosts load.' : 'No hosts found.'}
                    // a phone card shows the same fields the person chose for the table
                    cardColumns={this.state.hostColumns.filter(column => column.visible).map(column => column.id)}
                    columnDefinitions={[
                        {id: 'instance-name', header: 'Instance name', cell: (item: any) => item.instance_name ?? <span className="mono">{item.instance_id}</span>, sortingField: 'instance_name', isRowHeader: true},
                        {id: 'module-id', header: 'Module ID', cell: (item: any) => item.module_id ? <span className="mono">{item.module_id}</span> : DASH, sortingField: 'module_id'},
                        {id: 'node-type', header: 'Node type', width: 160, cell: (item: any) => <Category entry={NODE_TYPES[item.node_type]}/>, sortingField: 'node_type'},
                        {id: 'module-version', header: 'Version', width: 120, cell: version, sortingField: 'module_version'},
                        {id: 'instance-type', header: 'Instance type', width: 172, nowrap: true, cell: (item: any) => <span className="mono">{item.instance_type}</span>, sortingField: 'instance_type'},
                        {id: 'availability-zone', header: 'Zone', width: 120, hideBelow: 820, cell: (item: any) => <span className="mono">{item.availability_zone}</span>, sortingField: 'availability_zone'},
                        {id: 'instance-state', header: 'State', width: 140, cell: (item: any) => {
                            if (item.instance_state === 'running') return <StatusIndicator type="success">Running</StatusIndicator>
                            if (item.instance_state === 'stopped') return <StatusIndicator type="stopped">Stopped</StatusIndicator>
                            if (item.instance_state === 'terminated') return <StatusIndicator type="stopped">Terminated</StatusIndicator>
                            return <StatusIndicator type="in-progress">{sentenceCase(String(item.instance_state ?? 'Unknown'))}</StatusIndicator>
                        }, sortingField: 'instance_state'},
                        {id: 'private-ip', header: 'Private IP', width: 140, cell: (item: any) => ip(item.private_ip), sortingField: 'private_ip'},
                        {id: 'public-ip', header: 'Public IP', width: 140, cell: (item: any) => ip(item.public_ip), sortingField: 'public_ip', cardHidden: true},
                        {id: 'connect', header: <span className="ui-sr-only">Connect</span>, cell: (item: any) => item.instance_state === 'running'
                            ? <Link external={true} href={item.session_manager_url} ariaLabel={`Connect to ${item.instance_name ?? item.instance_id} with Session Manager`}>Connect</Link> : DASH},
                    ]}
                    sortingColumn={{
                        sortingField: this.state.instancesSortingColumn
                    }}
                    sortingDescending={this.state.instancesSortingDescending}
                    onSortingChange={({detail}) => {
                        const newSortingColumn = detail.sortingColumn.sortingField as string;
                        const newSortingDescending = detail.isDescending ?? false;
                        this.setState({
                            instances: this.sortInstances(this.state.instances, newSortingColumn, newSortingDescending),
                            instancesSortingColumn: newSortingColumn,
                            instancesSortingDescending: newSortingDescending
                        });
                    }}
                />
            </SpaceBetween>
        )
    }

    // Sort modules based on current sorting state
    sortModules(modules: any[], sortingColumn: string, isDescending: boolean): any[] {
        if (!modules || modules.length === 0) return [];

        // Create a copy to avoid mutating the original array
        const sortedModules = [...modules];

        sortedModules.sort((a, b) => {
            let valueA, valueB;

            // Get values based on sorting column
            switch (sortingColumn) {
                case 'title':
                    // sorted by the name on screen, not the API's legacy title
                    valueA = moduleTitle(a.name, a.title).toLowerCase();
                    valueB = moduleTitle(b.name, b.title).toLowerCase();
                    return isDescending ? valueB.localeCompare(valueA) : valueA.localeCompare(valueB);
                case 'module_id':
                case 'version':
                    valueA = (a[sortingColumn] || '').toString().toLowerCase();
                    valueB = (b[sortingColumn] || '').toString().toLowerCase();
                    return isDescending
                        ? valueB.localeCompare(valueA)
                        : valueA.localeCompare(valueB);

                case 'type':
                    valueA = (a.type || '').toString().toLowerCase();
                    valueB = (b.type || '').toString().toLowerCase();
                    return isDescending
                        ? valueB.localeCompare(valueA)
                        : valueA.localeCompare(valueB);

                case 'status':
                    // Sort "deployed" before "not-deployed"
                    const statusOrder: Record<string, number> = {
                        'deployed': 1,
                        'not-deployed': 0
                    };
                    const statusA = a.status as string || '';
                    const statusB = b.status as string || '';
                    const result = (statusOrder[statusA] || 0) - (statusOrder[statusB] || 0);
                    return isDescending ? -result : result;

                default:
                    return 0;
            }
        });

        return sortedModules;
    }

    // Sort instances based on current sorting state
    sortInstances(instances: any[], sortingColumn: string, isDescending: boolean): any[] {
        if (!instances || instances.length === 0) return [];

        // Create a copy to avoid mutating the original array
        const sortedInstances = [...instances];

        sortedInstances.sort((a, b) => {
            let valueA, valueB;

            // Get values based on sorting column
            switch (sortingColumn) {
                case 'instance_name':
                case 'module_id':
                case 'module_version':
                case 'instance_type':
                case 'availability_zone':
                case 'private_ip':
                case 'public_ip':
                    valueA = (a[sortingColumn] || '').toString().toLowerCase();
                    valueB = (b[sortingColumn] || '').toString().toLowerCase();
                    return isDescending
                        ? valueB.localeCompare(valueA)
                        : valueA.localeCompare(valueB);

                case 'node_type':
                    valueA = (a.node_type || '').toString().toLowerCase();
                    valueB = (b.node_type || '').toString().toLowerCase();
                    return isDescending
                        ? valueB.localeCompare(valueA)
                        : valueA.localeCompare(valueB);

                case 'instance_state':
                    // Order: running > others > stopped > terminated
                    const stateOrder: Record<string, number> = {
                        'running': 3,
                        'stopped': 1,
                        'terminated': 0
                    };
                    const stateA = a.instance_state as string || '';
                    const stateB = b.instance_state as string || '';
                    // Default to 2 for other states to position them between running and stopped
                    const result = (stateOrder[stateA] ?? 2) - (stateOrder[stateB] ?? 2);
                    return isDescending ? -result : result;

                default:
                    return 0;
            }
        });

        return sortedInstances;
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
                        text: 'Cluster management',
                        href: '#/cluster/status'
                    },
                    {
                        text: 'Status',
                        href: ''
                    }
                ]}
                header={<Header variant="h1" description={this.summary()}>Health</Header>}
                contentType={"default"}
                content={
                    <SpaceBetween size="l">
                        {this.buildModuleInfo()}
                        {!(this.state.containerControlPlane && this.state.hostsLoaded && !this.state.instances_loading && this.state.instances.length === 0) && this.buildHostInfo()}
                        <p className="admin-muted">To restart services or change capacity, follow the <Link external href="https://docs.idea-hpc.com/first-time-users/cluster-operations">CLI runbooks</Link>.</p>
                    </SpaceBetween>
                }/>
        )
    }
}

export default withRouter(ClusterStatus)
