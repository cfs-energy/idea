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
import {SchedulerAdminClient} from "../../client";
import {AppContext} from "../../common";
import {HpcQueueProfile} from '../../client/data-model'
import {clusterNodesPerJob, listAllProjects, nodesPerJobLimit, queueLimitLabel} from "./hpc-utils";
import IdeaSplitPanel from "../../components/split-panel";
import {TableProps} from "../../ui";
import Utils from "../../common/utils";
import {ColumnLayout, StatusIndicator, Tabs, usePhone} from "../../ui";
import {KeyValue, KeyValueGroup} from "../../components/key-value";
import {InstanceTypeLevels} from "../../components/availability/availability";
import {queueParams as queueDefaults} from "./hpc-utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {ProjectSummary} from "./hpc-cells";

/** A queue profile at its limit, in one mono line: what is waiting and how much of the limit is in use. */
export function queueLimitLine(queue: HpcQueueProfile): string {
    const info = queue.limit_info
    const what = queueLimitLabel(info?.limit_type) ?? 'in use'
    const usage = (current?: number, threshold?: number) => `${current ?? '\u2013'} of ${threshold ?? '\u2013'}`
    return [
        `${queue.queue_size ?? '\u2013'} queued`,
        `${usage(info?.queue_current, info?.queue_threshold)} ${what}`,
        info?.group_threshold != null ? `group ${usage(info.group_current, info.group_threshold)}` : ''
    ].filter(Boolean).join(' \u00b7 ')
}

/** A limit of 0 is "no limit" in a queue profile; shown as a bare 0 it reads as "nothing allowed". */
export const noLimitIfZero = (value?: number) => value === 0 ? 'No limit' : value

/** The limit a blocked queue hit, by name: "At limit" alone left the reader guessing which. */
const LIMIT_NAMES: {[limitType: string]: string} = {
    max_running_jobs: 'running-jobs limit',
    max_provisioned_instances: 'instance limit'
}

/** Whether the numbers the scheduler sent show the limit reached, for the queue or its group. */
export function limitReached(queue: HpcQueueProfile): boolean {
    const info = queue.limit_info
    const full = (current?: number, threshold?: number) => current != null && threshold != null && current >= threshold
    return full(info?.queue_current, info?.queue_threshold) || full(info?.group_current, info?.group_threshold)
}

/** A queue profile's one state: off, waiting on a limit, provisioning, nothing waiting, or on but not yet reported. */
export function QueueStatus({queue}: {queue: HpcQueueProfile}) {
    if (!queue.enabled) {
        return <StatusIndicator type="stopped">Disabled</StatusIndicator>
    }
    // the scheduler's active and idle say whether jobs wait for machines, not whether jobs run:
    // "Idle" beside a profile with running jobs read as nothing happening
    if (queue.status === 'active') return <StatusIndicator type="info">Provisioning</StatusIndicator>
    if (queue.status === 'idle') return <StatusIndicator type="success">Nothing waiting</StatusIndicator>
    if (queue.status !== 'blocked') {
        // the scheduler sends no status for a queue it has not started provisioning for
        return <span title="The scheduler has not reported this queue yet"><StatusIndicator type="info">Enabled</StatusIndicator></span>
    }
    // a queue at its limit is working as configured: jobs wait their turn, nothing is broken.
    // amber only when the numbers show the limit reached; otherwise the figures below say why not
    const name = LIMIT_NAMES[queue.limit_info?.limit_type ?? '']
    return <div className="hpc-status">
        <StatusIndicator type={limitReached(queue) ? 'warning' : 'pending'}>{name ? `At ${name}` : 'At a queue limit'}</StatusIndicator>
        <div className="hpc-state-line mono">{queueLimitLine(queue)}</div>
    </div>
}

const instanceTypesOf = (queue: HpcQueueProfile): string[] => queue.default_job_params?.instance_types ?? []

/** The columns of the queue table. total: how many projects there are, so a profile open to every one says so. */
export function queueColumns(totalProjects?: number): TableProps.ColumnDefinition<HpcQueueProfile>[] {
    return [
        {
            id: 'queue-profile',
            header: <span className="hpc-nowrap">Queue profile</span>,
            isRowHeader: true,
            cell: queue => queue.title || queue.name,
            sortingField: 'name'
        },
        {
            id: 'queues',
            header: 'Queues',
            cell: queue => Utils.isEmpty(queue.queues) ? '\u2013' : <span className="mono">{queue.queues!.join(', ')}</span>,
            sortingComparator: (a, b) => (a.queues || []).length - (b.queues || []).length
        },
        {
            id: 'status',
            header: 'State',
            cardSpan: 'full',
            cardLabel: false,
            cell: queue => <QueueStatus queue={queue}/>,
            sortingComparator: (a, b) => {
                // active, then idle, then at limit, then not reported, then off
                const rank = (queue: HpcQueueProfile) => !queue.enabled ? -1 : !queue.status ? 0 : queue.status === 'active' ? 3 : queue.status === 'idle' ? 2 : 1
                return rank(a) - rank(b)
            }
        },
        {
            // jobs the profile has yet to provision machines for (the scheduler's provisioning queue)
            id: 'waiting',
            header: 'Waiting',
            align: 'end',
            // a disabled profile still shows what waits on it: those jobs sit until it is enabled again
            cell: queue => queue.queue_size != null ? <span className="mono">{queue.queue_size}</span> : <span className="mono hpc-cost-none">{'\u2013'}</span>,
            sortingComparator: (a, b) => (a.queue_size ?? -1) - (b.queue_size ?? -1)
        },
        {
            id: 'instance-types',
            header: 'Instance types',
            cell: queue => instanceTypesOf(queue).length ? <span className="mono hpc-wrap">{instanceTypesOf(queue).join(', ')}</span> : <span className="hpc-cost-none">{'\u2013'}</span>
        },
        {
            id: 'projects',
            header: 'Projects',
            cell: queue => <ProjectSummary projects={queue.projects} total={totalProjects}/>,
            sortingComparator: (a, b) => (a.projects || []).length - (b.projects || []).length
        }
    ]
}

export const HPC_QUEUE_TABLE_COLUMN_DEFINITIONS = queueColumns()

/** A queue profile on a phone: its title over its queues, then its state across the card (no label: it names
 * itself), what waits and its instance types. */
export const QUEUE_CARD_COLUMNS = ['queue-profile', 'queues', 'status', 'waiting', 'instance-types']

export interface QueuesProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
    phone?: boolean
}

export interface QueuesState {
    splitPanelOpen: boolean
    queueSelected: boolean
    // capacity readings for the queues' instance types (Scheduler.ListInstanceAvailability)
    availability?: { [key: string]: any }
    // the Projects column shows once any profile is limited to projects: a column of dashes says nothing
    anyProjects: boolean
    // how many enabled projects there are: a profile open to all of them says "All projects"
    totalProjects?: number
    // scheduler.job_provisioning.max_nodes_per_job: what a profile's 0 nodes-per-job limit falls back to
    clusterNodeLimit?: number
}

class Queues extends Component<QueuesProps, QueuesState> {
    listing: RefObject<IdeaListView | null>

    constructor(props: QueuesProps) {
        super(props);
        this.listing = React.createRef()
        this.state = {
            splitPanelOpen: false,
            queueSelected: false,
            anyProjects: false
        }
    }

    componentDidMount() {
        // a hint only: no readings, no badges
        AppContext.get().client().scheduler().listInstanceAvailability()
            .then(result => this.setState({availability: result.readings ?? {}}))
            .catch(() => undefined)
        AppContext.get().getClusterSettingsService().getSchedulerSettings()
            .then(settings => this.setState({clusterNodeLimit: clusterNodesPerJob(settings)}))
            .catch(() => undefined)
        listAllProjects(AppContext.get().client().projects())
            .then(projects => this.setState({totalProjects: projects.filter(project => project.enabled !== false).length}))
            .catch(() => undefined)
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    isSelected(): boolean {
        return this.state.queueSelected
    }

    getSelected(): HpcQueueProfile | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    isSelectedQueueProfileEnabled(): boolean {
        if (!this.isSelected()) {
            return false
        }
        if (this.getSelected()?.enabled != null) {
            return this.getSelected()!.enabled!
        }
        return false
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                preferencesKey={'queues'}
                showPreferences={false}
                title="Queues"
                description="Each profile sets the defaults, limits and projects of one or more scheduler queues."
                cardColumns={QUEUE_CARD_COLUMNS}
                selectionType="single"
                primaryAction={{
                    id: 'submit-queue',
                    text: 'Create queue profile',
                    onClick: () => {
                        this.props.navigate('/soca/queues/create')
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                // a phone shows the menu once a profile is picked: disabled, it is a blank square
                secondaryActions={this.props.phone && !this.isSelected() ? [] : [
                    {
                        id: 'edit-queue-profile',
                        text: 'Edit queue profile',
                        onClick: () => {
                            this.props.navigate(`/soca/queues/update?id=${this.getSelected()?.queue_profile_id}`)
                        }
                    },
                    {
                        id: 'enable-queue-profile',
                        text: (this.isSelectedQueueProfileEnabled()) ? 'Disable queue profile' : 'Enable queue profile',
                        onClick: () => {
                            if (this.isSelectedQueueProfileEnabled()) {
                                this.schedulerAdmin().disableQueueProfile({
                                    queue_profile_id: this.getSelected()?.queue_profile_id
                                }).then(_ => {
                                    this.setState({
                                        queueSelected: false
                                    }, () => {
                                        this.props.onFlashbarChange({
                                            items: [
                                                {
                                                    type: 'success',
                                                    content: `Queue profile ${this.getSelected()?.name} disabled.`,
                                                    dismissible: true
                                                }
                                            ]
                                        })
                                        this.getListing().fetchRecords()
                                    })
                                }, error => {
                                    this.props.onFlashbarChange({
                                        items: [
                                            {
                                                type: 'error',
                                                content: `Failed to disable queue profile: ${error.message}`,
                                                dismissible: true
                                            }
                                        ]
                                    })
                                })
                            } else {
                                this.schedulerAdmin().enableQueueProfile({
                                    queue_profile_id: this.getSelected()?.queue_profile_id
                                }).then(_ => {
                                    this.setState({
                                        queueSelected: false
                                    }, () => {
                                        this.props.onFlashbarChange({
                                            items: [
                                                {
                                                    type: 'success',
                                                    content: `Queue profile ${this.getSelected()?.name} enabled.`,
                                                    dismissible: true
                                                }
                                            ]
                                        })
                                        this.getListing().fetchRecords()
                                    })
                                }, error => {
                                    this.props.onFlashbarChange({
                                        items: [
                                            {
                                                type: 'error',
                                                content: `Failed to enable queue profile: ${error.message}`,
                                                dismissible: true
                                            }
                                        ]
                                    })
                                })
                            }
                        }
                    },
                ]}
                onRefresh={() => {
                    this.setState({
                        queueSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        queueSelected: true,
                        splitPanelOpen: true
                    }, () => {
                    })
                }}
                onFetchRecords={() => {
                    return this.schedulerAdmin().listQueueProfiles({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator()
                    })
                }}
                onRecordsFetched={(listing: HpcQueueProfile[]) => {
                    const anyProjects = listing.some(queue => !Utils.isEmpty(queue.projects))
                    if (anyProjects !== this.state.anyProjects) this.setState({anyProjects})
                }}
                columnDefinitions={queueColumns(this.state.totalProjects).filter(column => this.state.anyProjects || column.id !== 'projects')}
                defaultSortingColumn="queue-profile"
                defaultSortingDescending={false}
            />
        )
    }

    buildSplitPanelContent() {
        const selected = () => this.getSelected()!
        const jobParams = () => selected().default_job_params!
        const queueParams = () => selected().queue_management_params!
        const queueUtils = () => queueDefaults(selected())
        return (
            this.isSelected() &&
            <IdeaSplitPanel
                title={this.getSelected()?.title || this.getSelected()?.name || 'Queue profile'}
            >
                <Tabs
                    tabs={[
                        {
                            label: 'Queue info',
                            id: 'queue-info',
                            content: (
                                <ColumnLayout columns={3}>
                                    <KeyValue title="Queue Profile" value={selected().name}/>
                                    <KeyValue title="Queues" value={selected().queues}/>
                                    <KeyValue title="Enabled" value={selected().enabled}/>
                                    <KeyValue title="Queue Mode" value={selected().queue_mode}/>
                                    {!Utils.asBoolean(selected().keep_forever) && <KeyValue title="Scaling Mode" value={selected().scaling_mode}/>}
                                    <KeyValue title="Terminate When Idle" value={selected().terminate_when_idle} suffix="minutes"/>
                                    <KeyValue title="Keep nodes running" value={selected().keep_forever} type="boolean"/>
                                </ColumnLayout>
                            )
                        },
                        {
                            label: 'What jobs may ask for',
                            id: 'queue-acl',
                            content: (
                                <ColumnLayout columns={3}>
                                    <KeyValue title="Allowed Instance Types">
                                        <InstanceTypeLevels types={queueParams().allowed_instance_types} readings={this.state.availability}/>
                                    </KeyValue>
                                    <KeyValue title="Excluded Instance Types"
                                              value={queueParams().excluded_instance_types}/>
                                    <KeyValue title="Locked parameters"
                                              value={queueParams().restricted_parameters}/>
                                    <KeyValue title="Allowed Instance Profiles"
                                              value={queueParams().allowed_instance_profiles}/>
                                    <KeyValue title="Allowed Security Groups"
                                              value={queueParams().allowed_security_groups}/>
                                    <KeyValue title="Jobs may create a new FSx for Lustre"
                                              value={queueParams().allow_new_fsx_lustre !== false}/>
                                </ColumnLayout>
                            )
                        },
                        {
                            label: 'Limits',
                            id: 'queue-limits',
                            content: (
                                <ColumnLayout columns={3}>
                                    <KeyValue title="Running jobs limit" value={noLimitIfZero(queueParams().max_running_jobs)}/>
                                    <KeyValue title="Running instances limit" value={noLimitIfZero(queueParams().max_provisioned_instances)}/>
                                    <KeyValue title="Provisioned capacity limit" value={noLimitIfZero(queueParams().max_provisioned_capacity)}/>
                                    <KeyValue title="Nodes per job limit" value={nodesPerJobLimit(queueParams().max_nodes_per_job, this.state.clusterNodeLimit)}/>
                                    <KeyValue title="Wait on any job with licenses" value={queueParams().wait_on_any_job_with_license}
                                              type="boolean"/>

                                </ColumnLayout>
                            )
                        },
                        {
                            label: 'Job defaults',
                            id: 'compute-stack-parameters',
                            content: (
                                <ColumnLayout columns={2}>
                                    <KeyValueGroup title="Instance Info">
                                        <KeyValue title="Base OS" value={jobParams().base_os}/>
                                        <KeyValue title="Instance AMI" value={jobParams().instance_ami}/>
                                        <KeyValue title="Instance Types">
                                            <InstanceTypeLevels types={jobParams().instance_types} readings={this.state.availability}/>
                                        </KeyValue>
                                        <KeyValue title="Keep EBS Volumes" value={jobParams().keep_ebs_volumes}/>
                                        <KeyValue title="Root Storage Size" value={jobParams().root_storage_size} type="memory"/>
                                        <KeyValue title="Enable Elastic Fabric Adapter (EFA)" value={jobParams().enable_efa_support}/>
                                        <KeyValue title="Force Reserved Instances" value={jobParams().force_reserved_instances}/>
                                        <KeyValue title="Enable Hyper-Threading" value={jobParams().enable_ht_support}/>
                                    </KeyValueGroup>

                                    <KeyValueGroup title="Network and Security">
                                        <KeyValue title="Subnet Ids" value={jobParams().subnet_ids}/>
                                        <KeyValue title="Security Groups" value={jobParams().security_groups}/>
                                        <KeyValue title="Instance Profile" value={jobParams().instance_profile}/>
                                        <KeyValue title="Enable Placement Group" value={jobParams().enable_placement_group}/>
                                    </KeyValueGroup>

                                    <KeyValueGroup title="Spot Fleet">
                                        <KeyValue title="Is Spot?" value={jobParams().spot}/>
                                        {queueUtils().isEnableSpot() &&
                                            <KeyValue title="Spot Price" value={jobParams().spot_price} type="amount"/>}
                                        {queueUtils().isEnableSpot() &&
                                            <KeyValue title="Spot Allocation Count" value={jobParams().spot_allocation_count}/>}
                                        {queueUtils().isEnableSpot() &&
                                            <KeyValue title="Spot Allocation Strategy" value={jobParams().spot_allocation_strategy}/>}
                                    </KeyValueGroup>

                                    {!queueUtils().isScratchStorageEnabled() &&
                                        <KeyValueGroup title="Scratch Storage">
                                            <KeyValue title="Is Enabled?" value={false}/>
                                        </KeyValueGroup>
                                    }

                                    {queueUtils().isScratchEBS() &&
                                        <KeyValueGroup title="Scratch Storage: EBS">
                                            <KeyValue title="EBS: Storage Size" value={jobParams().scratch_storage_size}
                                                      type="memory"/>
                                            <KeyValue title="EBS Storage IOPS" value={jobParams().scratch_storage_iops}/>
                                        </KeyValueGroup>
                                    }

                                    {queueUtils().isScratchExistingFsxLustre() &&
                                        <KeyValueGroup title="Scratch Storage: Existing FSx for Lustre">
                                            <KeyValue title="Existing FSx Lustre" value={jobParams().fsx_lustre?.existing_fsx}/>
                                        </KeyValueGroup>
                                    }
                                    {queueUtils().isScratchNewFsxLustre() && <KeyValueGroup title="Scratch Storage: New FSx for Lustre">
                                        <KeyValue title="S3 Backend" value={jobParams().fsx_lustre?.s3_backend}/>
                                        <KeyValue title="Import Path" value={jobParams().fsx_lustre?.import_path}/>
                                        <KeyValue title="Export Path" value={jobParams().fsx_lustre?.export_path}/>
                                        <KeyValue title="Deployment Type" value={jobParams().fsx_lustre?.deployment_type}/>
                                        <KeyValue title="Per Unit Throughput" value={jobParams().fsx_lustre?.per_unit_throughput}/>
                                        <KeyValue title="Size" value={jobParams().fsx_lustre?.size} type="memory"/>
                                    </KeyValueGroup>
                                    }

                                    <KeyValueGroup title="Metrics">
                                        <KeyValue title="Enable System Metrics" value={jobParams().enable_system_metrics}/>
                                    </KeyValueGroup>
                                </ColumnLayout>
                            )
                        }
                    ]}
                />
            </IdeaSplitPanel>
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
                        text: 'Queues',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildListing()}
                    </div>
                }
                splitPanelOpen={this.state.splitPanelOpen}
                splitPanel={this.buildSplitPanelContent()}
                onSplitPanelToggle={(event:any) => {
                    this.setState({
                        splitPanelOpen: event.detail.open
                    })
                }}
            />
        )
    }
}

function PhoneAwareQueues(props: QueuesProps) {
    return <Queues {...props} phone={usePhone()}/>
}

export default withRouter(PhoneAwareQueues)
