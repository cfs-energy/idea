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

import {IdeaFormValidate} from "../../components/form-field/form-field";
import React, {Component, RefObject} from "react";

import IdeaWizard from '../../components/wizard'
import Utils from "../../common/utils";
import {AppContext} from "../../common";
import {HpcQueueProfile, Project, SocaUserInputParamMetadata} from "../../client/data-model";
import {allowNewFsxLustreInitialValue, fsxThroughputFormValues, prepareQueueProfileForSave, SCRATCH_OFF_NOTICE, SCRATCH_PROVIDER_NOTICE, scratchProviderShown, snapshotQueueProfile, SPOT_OFF_NOTICE} from "./hpc-utils";
import {SchedulerAdminClient} from "../../client";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {Box, Header, Mono} from "../../ui";
import {isNotFound, LoadFailed} from "./load-failed";
import {clusterNodesPerJob, listAllProjects, nodesPerJobLimit, withStoredChoices} from "./hpc-utils";

export interface HpcUpdateQueueProfileProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface HpcUpdateQueueProfileState {
    queueProfile?: HpcQueueProfile
    isCreate: boolean
    queueProfileId?: string
    projects: Project[]
    // the profile as last loaded or saved: deep-copied and frozen, never bound to the form,
    // which edits its values in place
    loaded: any
    loadError?: string
    // the link names no profile, or one that does not exist
    loadMissing?: string
    // scheduler.job_provisioning.max_nodes_per_job: what a 0 nodes-per-job limit falls back to
    clusterNodeLimit?: number
}

export class HpcUpdateQueueProfile extends Component<HpcUpdateQueueProfileProps, HpcUpdateQueueProfileState> {

    wizard: RefObject<IdeaWizard | null>

    constructor(props: HpcUpdateQueueProfileProps) {
        super(props);
        this.wizard = React.createRef()
        this.state = {
            queueProfile: {},
            isCreate: this.props.location.pathname.startsWith('/soca/queues/create'),
            queueProfileId: '',
            projects: [],
            loaded: snapshotQueueProfile({})
        }
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    getWizard(): IdeaWizard {
        return this.wizard.current!
    }

    isCreate(): boolean {
        return this.state.isCreate
    }

    isUpdate(): boolean {
        return !this.isCreate()
    }

    componentDidMount() {
        this.load()
        AppContext.get().getClusterSettingsService().getSchedulerSettings()
            .then(settings => this.setState({clusterNodeLimit: clusterNodesPerJob(settings)}))
            .catch(() => undefined)
    }

    load = () => {
        this.setState({loadError: undefined, loadMissing: undefined})
        if (this.isUpdate()) {
            const query = new URLSearchParams(this.props.location.search)
            const queueProfileId = Utils.asString(query.get('id'))
            if (Utils.isEmpty(queueProfileId)) {
                this.setState({loadMissing: 'No queue profile was named in this link.'})
                return
            }
            this.schedulerAdmin().getQueueProfile({
                queue_profile_id: queueProfileId
            }).then(result => {
                this.setState({
                    queueProfile: result.queue_profile,
                    queueProfileId: queueProfileId,
                    loaded: snapshotQueueProfile(result.queue_profile)
                })
            }).catch(error => isNotFound(error)
                ? this.setState({loadMissing: `There is no queue profile ${queueProfileId}.`})
                : this.setState({loadError: error?.message || ''}))
        }
    }

    isReady(): boolean {
        if (this.isCreate()) {
            return true
        } else {
            return Utils.isNotEmpty(this.state.queueProfileId)
        }
    }

    getValues(): any {
        let project_ids: any = []
        this.state.queueProfile?.projects?.forEach(project => {
            project_ids.push(project.project_id)
        })
        // a deep copy: the wizard edits its values in place, and a shallow spread let it edit
        // the page's profile too (round 5 B1)
        const queueProfile = JSON.parse(JSON.stringify(this.state.queueProfile || {}))
        return {
            ...queueProfile,
            queue_management_params: {
                ...queueProfile.queue_management_params,
                allow_new_fsx_lustre: allowNewFsxLustreInitialValue(this.isCreate(), this.state.queueProfile)
            },
            project_ids: project_ids,
            fsx_lustre_throughput: fsxThroughputFormValues(this.state.queueProfile?.default_job_params?.fsx_lustre)
        }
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
                        href: '#/soca/queues'
                    },
                    {
                        text: (this.isCreate()) ? 'Create queue profile' : 'Edit queue profile',
                        href: '#'
                    }
                ]}
                contentType={"wizard"}
                header={<Header variant="h2">{this.isCreate() ? 'Create queue profile'
                    : <>Edit queue profile {this.state.queueProfile?.name && <Mono>{this.state.queueProfile.name}</Mono>}</>}</Header>}
                content={this.state.loadError !== undefined || this.state.loadMissing
                    ? <LoadFailed what="queue profile" message={this.state.loadError} missing={this.state.loadMissing} onRetry={this.load}
                                  onBack={() => this.props.navigate('/soca/queues')} backLabel="Back to queues"/>
                    : this.isReady() &&
                    <IdeaWizard
                        ref={this.wizard}
                        values={this.getValues()}
                        onFetchOptions={(request) => {
                            if (request.param === 'project_ids') {
                                return listAllProjects(AppContext.get().client().projects()).then(projects => {
                                    let choices: any = []
                                    projects.forEach(project => {
                                        choices.push({
                                            title: project.title,
                                            value: project.project_id,
                                            description: project.name
                                        })
                                    })
                                    return {
                                        listing: choices
                                    }
                                })
                            }
                            return Promise.resolve({})
                        }}
                        module={withStoredChoices({
                            name: 'queue-profile-wizard',
                            sections: [
                                {
                                    name: 'basic',
                                    title: 'Queue profile',
                                    description: 'A queue profile holds the settings for one or more scheduler queues. They apply to every job submitted to those queues.',
                                    required: true,
                                    groups: [
                                        {
                                            title: 'Basics',
                                            name: 'basic-info',
                                            description: 'What the profile is called and who can use it.',
                                            params: [
                                                {
                                                    name: 'name',
                                                    title: 'Name',
                                                    description: 'Lowercase letters, digits and hyphens. It cannot be changed later.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    validate: {
                                                        required: true,
                                                        regex: '^[a-z0-9-]{3,}$',
                                                        message: 'Use at least 3 lowercase letters, digits or hyphens.'
                                                    } as IdeaFormValidate
                                                },
                                                {
                                                    name: 'title',
                                                    title: 'Title',
                                                    description: 'The name people see in the portal.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'project_ids',
                                                    title: 'Projects',
                                                    description: 'Only members of these projects can submit to the queues in this profile.',
                                                    param_type: 'select',
                                                    multiple: true,
                                                    data_type: 'str',
                                                    validate: {
                                                        required: true
                                                    },
                                                    dynamic_choices: true
                                                }
                                            ]
                                        },
                                        {
                                            title: 'Queues',
                                            name: 'queue-profile-info',
                                            params: [
                                                {
                                                    name: 'queues',
                                                    title: 'Scheduler queues',
                                                    description: 'Queues that do not exist yet are created. Jobs in the first queue are provisioned before jobs in later ones.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true,
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'queue_mode',
                                                    title: 'Queue mode',
                                                    description: 'The order the queue provisions its waiting jobs in.',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'fifo',
                                                    choices: [
                                                        {
                                                            title: 'First in, first out (FIFO)',
                                                            description: 'Jobs start in the order they were submitted.',
                                                            value: 'fifo'
                                                        },
                                                        // every SocaQueueMode the scheduler accepts: a profile stored with one the
                                                        // form did not list had no selected option, and the review step crashed on it
                                                        {
                                                            title: 'Fair share',
                                                            description: 'Owners with fewer running jobs go first, and a waiting job gains priority over time.',
                                                            value: 'fairshare'
                                                        },
                                                        {
                                                            title: 'License optimized',
                                                            description: 'In order, but a job short of licenses waits without holding up the jobs behind it.',
                                                            value: 'license-optimized'
                                                        }
                                                    ],
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'keep_forever',
                                                    title: 'Keep nodes running (always-on queue)',
                                                    description: 'Keep nodes running after jobs finish. You terminate them yourself.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false,
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'scaling_mode',
                                                    title: 'Scaling mode',
                                                    description: 'How the queue adds capacity for new jobs.',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'single-job',
                                                    choices: [
                                                        {
                                                            title: 'Single job',
                                                            description: 'Each job gets its own new nodes.',
                                                            value: 'single-job'
                                                        },
                                                        {
                                                            title: 'Batch',
                                                            description: 'Jobs submitted close together are provisioned as a batch, and new jobs reuse running nodes when they fit. Capacity follows the batches.',
                                                            value: 'batch'
                                                        }
                                                    ],
                                                    validate: {
                                                        required: true
                                                    },
                                                    when: {
                                                        param: 'keep_forever',
                                                        eq: false
                                                    }
                                                },
                                                {
                                                    name: 'terminate_when_idle',
                                                    title: 'Terminate when idle (minutes)',
                                                    description: 'Nodes idle this long are terminated. Required for batch scaling; optional for an always-on queue.',
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 0,
                                                    validate: {
                                                        required: true,
                                                        min: 0
                                                    },
                                                    when: {
                                                        or: [
                                                            {
                                                                param: 'keep_forever',
                                                                eq: true
                                                            },
                                                            {
                                                                param: 'scaling_mode',
                                                                not_eq: 'single-job'
                                                            }
                                                        ]
                                                    }
                                                }
                                            ]
                                        },
                                        {
                                            name: 'queue-limits',
                                            title: 'Limits',
                                            params: [
                                                {
                                                    name: 'queue_management_params.max_running_jobs',
                                                    title: 'Running jobs limit',
                                                    description: 'Across every queue in this profile. 0 means no limit.',
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 0,
                                                    validate: {
                                                        required: true,
                                                        min: 0
                                                    }
                                                },
                                                {
                                                    name: 'queue_management_params.max_provisioned_instances',
                                                    title: 'Running instances limit',
                                                    description: 'EC2 instances across every queue in this profile. 0 means no limit.',
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 0,
                                                    validate: {
                                                        required: true,
                                                        min: 0
                                                    }
                                                },
                                                {
                                                    name: 'queue_management_params.max_nodes_per_job',
                                                    title: 'Nodes per job limit',
                                                    description: `The largest job this profile accepts. 0 uses the cluster-wide limit${this.state.clusterNodeLimit ? ` (${this.state.clusterNodeLimit.toLocaleString()} nodes)` : ''}.`,
                                                    custom: {zero_label: nodesPerJobLimit(0, this.state.clusterNodeLimit)},
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 0,
                                                    validate: {
                                                        required: true,
                                                        min: 0
                                                    }
                                                }
                                            ]
                                        },
                                        {
                                            name: 'queue-acls',
                                            title: 'What jobs may ask for',
                                            description: 'Limits on the parameters people set when they submit.',
                                            params: [
                                                {
                                                    name: 'queue_management_params.allowed_instance_types',
                                                    title: 'Allowed instance types',
                                                    description: 'Instance types or families jobs may run on.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'queue_management_params.excluded_instance_types',
                                                    title: 'Excluded instance types',
                                                    description: 'Instance types or families jobs may not run on.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'queue_management_params.restricted_parameters',
                                                    title: 'Locked parameters',
                                                    description: 'Job parameters people cannot change from this profile\'s defaults.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'queue_management_params.allow_new_fsx_lustre',
                                                    title: 'Jobs may create a new FSx for Lustre',
                                                    description: 'Lets jobs on this queue create a new FSx for Lustre file system for their scratch storage (fsx_lustre=true or an S3 bucket). The file system is billed while the job runs. Mounting an existing file system is not affected.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                },
                                                {
                                                    name: 'queue_management_params.allowed_security_groups',
                                                    title: 'Allowed security groups',
                                                    description: 'Extra security groups a job may add with the security_groups parameter.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'queue_management_params.allowed_instance_profiles',
                                                    title: 'Allowed instance profiles',
                                                    description: 'Other IAM instance profiles a job may use with the instance_profile parameter.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                }
                                            ]
                                        },
                                    ]
                                },
                                {
                                    title: 'Job defaults',
                                    name: 'default-compute-stack',
                                    description: 'What a job on these queues gets unless it asks for something else.',
                                    required: true,
                                    groups: [
                                        {
                                            name: 'instance-info',
                                            title: 'Instances',
                                            params: [
                                                {
                                                    name: 'default_job_params.base_os',
                                                    title: 'Compute node OS',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'amazonlinux2023',
                                                    validate: {
                                                        required: true
                                                    },
                                                    choices: [
                                                        {
                                                            title: 'Amazon Linux 2023',
                                                            value: 'amazonlinux2023'
                                                        },
                                                        {
                                                            title: 'Red Hat Enterprise Linux 8',
                                                            value: 'rhel8'
                                                        },
                                                        {
                                                            title: 'Red Hat Enterprise Linux 9',
                                                            value: 'rhel9'
                                                        },
                                                        {
                                                            title: 'Red Hat Enterprise Linux 10',
                                                            value: 'rhel10'
                                                        },
                                                        {
                                                            title: 'Rocky Linux 8',
                                                            value: 'rocky8'
                                                        },
                                                        {
                                                            title: 'Rocky Linux 9',
                                                            value: 'rocky9'
                                                        },
                                                        {
                                                            title: 'Rocky Linux 10',
                                                            value: 'rocky10'
                                                        },
                                                        {
                                                            title: 'Ubuntu 22.04',
                                                            value: 'ubuntu2204'
                                                        },
                                                        {
                                                            title: 'Ubuntu 24.04',
                                                            value: 'ubuntu2404'
                                                        }
                                                    ]
                                                },
                                                {
                                                    name: 'default_job_params.instance_ami',
                                                    title: 'Instance AMI',
                                                    description: 'An AMI of the compute node OS above.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                },
                                                {
                                                    name: 'default_job_params.instance_types',
                                                    title: 'Instance types',
                                                    description: 'Smallest first, for example c8i.large, c8i.xlarge, c8i.2xlarge. Families can be mixed. With more than one type, capacity is weighted by size.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true,
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.root_storage_size',
                                                    title: 'Root volume size (GB)',
                                                    description: 'At least the size of the AMI\'s own volume.',
                                                    param_type: 'auto',
                                                    data_type: 'memory',
                                                    default: {
                                                        value: 10,
                                                        unit: 'gb'
                                                    },
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.keep_ebs_volumes',
                                                    title: 'Keep EBS volumes',
                                                    description: 'Keep a job\'s EBS volumes after it finishes.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                },
                                                {
                                                    name: 'default_job_params.enable_efa_support',
                                                    title: 'Elastic Fabric Adapter (EFA)',
                                                    description: 'Install EFA drivers on the nodes.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                },
                                                {
                                                    name: 'default_job_params.enable_ht_support',
                                                    title: 'Hyper-threading',
                                                    description: 'Jobs see every vCPU of the instance type instead of one per physical core.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                },
                                                {
                                                    name: 'default_job_params.force_reserved_instances',
                                                    title: 'Reserved instances only',
                                                    description: 'Jobs wait in the queue until reserved instances of their types are free.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                }
                                            ]
                                        },
                                        {
                                            name: 'spot-fleet',
                                            title: 'Spot',
                                            description: 'Run nodes on Spot capacity.',
                                            params: [
                                                {
                                                    name: 'default_job_params.spot',
                                                    title: 'Use Spot',
                                                    description: 'Provision nodes as Spot Instances where it can.',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false,
                                                    validate: {
                                                        required: true
                                                    }
                                                },
                                                // shown only when this edit turns stored Spot off
                                                ...(this.state.loaded?.default_job_params?.spot === true ? [{
                                                    name: SPOT_OFF_NOTICE,
                                                    title: 'Saving with Spot off clears this queue\'s stored Spot price, allocation count and allocation strategy.',
                                                    param_type: 'paragraph',
                                                    when: {
                                                        param: 'default_job_params.spot',
                                                        eq: false
                                                    }
                                                } as SocaUserInputParamMetadata] : []),
                                                {
                                                    name: 'default_job_params.spot_price',
                                                    title: 'Spot price',
                                                    description: 'The most to pay per instance-hour. 0 pays the current Spot price; a maximum means more interruptions.',
                                                    param_type: 'auto',
                                                    data_type: 'amount',
                                                    default: 0.0,
                                                    validate: {
                                                        required: true
                                                    },
                                                    when: {
                                                        param: 'default_job_params.spot',
                                                        eq: true
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.spot_allocation_count',
                                                    title: 'Spot nodes per job',
                                                    description: 'Mix On-Demand and Spot: at most this many of a job\'s nodes are Spot. Must be less than the job\'s node count.',
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 0,
                                                    validate: {
                                                        required: true
                                                    },
                                                    when: {
                                                        param: 'default_job_params.spot',
                                                        eq: true
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.spot_allocation_strategy',
                                                    title: 'Spot allocation strategy',
                                                    description: 'How Spot Fleet picks capacity pools.',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'capacity-optimized',
                                                    validate: {
                                                        required: true
                                                    },
                                                    when: {
                                                        param: 'default_job_params.spot',
                                                        eq: true
                                                    },
                                                    choices: [
                                                        {
                                                            title: 'Capacity optimized',
                                                            description: 'The pool least likely to be interrupted soon.',
                                                            value: 'capacity-optimized'
                                                        },
                                                        {
                                                            title: 'Lowest price',
                                                            description: 'The cheapest pool with capacity.',
                                                            value: 'lowest-price'
                                                        },
                                                        {
                                                            title: 'Diversified',
                                                            description: 'Spread across every pool.',
                                                            value: 'diversified'
                                                        }
                                                    ]
                                                }
                                            ]
                                        },
                                        {
                                            name: 'network-and-security',
                                            title: 'Network and security',
                                            params: [
                                                {
                                                    name: 'default_job_params.subnet_ids',
                                                    title: 'Subnet IDs',
                                                    description: 'Nodes launch in one of these, picked at random. Empty uses the cluster\'s private subnets.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'default_job_params.security_groups',
                                                    title: 'Security groups',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    multiple: true
                                                },
                                                {
                                                    name: 'default_job_params.instance_profile',
                                                    title: 'Instance profile ARN',
                                                    description: 'Empty uses the default instance profile for compute nodes.',
                                                    param_type: 'text',
                                                    data_type: 'str'
                                                },
                                                {
                                                    name: 'default_job_params.enable_placement_group',
                                                    title: 'Placement group',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                }
                                            ]
                                        },
                                        {
                                            title: 'Scratch storage',
                                            name: 'scratch-storage',
                                            params: [
                                                {
                                                    name: 'default_job_params.enable_scratch',
                                                    title: 'Scratch storage',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                },
                                                // shown only when this edit turns stored scratch off
                                                ...(this.state.loaded?.default_job_params?.enable_scratch === true ? [{
                                                    name: SCRATCH_OFF_NOTICE,
                                                    title: 'Saving with scratch storage off clears this queue\'s stored scratch and FSx for Lustre defaults (file system, bucket, paths, type, throughput and size). Turning scratch on again later starts from empty fields.',
                                                    param_type: 'paragraph',
                                                    when: {
                                                        param: 'default_job_params.enable_scratch',
                                                        eq: false
                                                    }
                                                } as SocaUserInputParamMetadata] : []),
                                                {
                                                    name: 'default_job_params.scratch_provider',
                                                    title: 'Scratch provider',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'ebs',
                                                    choices: [
                                                        {
                                                            title: 'EBS',
                                                            value: 'ebs'
                                                        },
                                                        {
                                                            title: 'FSx for Lustre, existing',
                                                            value: 'fsx-lustre-existing'
                                                        },
                                                        {
                                                            title: 'FSx for Lustre, new per job',
                                                            value: 'fsx-lustre-new'
                                                        }
                                                    ],
                                                    when: {
                                                        param: 'default_job_params.enable_scratch',
                                                        eq: true
                                                    }
                                                },
                                                // shown only when this edit switches a stored scratch provider
                                                ...(this.state.loaded?.default_job_params?.enable_scratch === true ? [{
                                                    name: SCRATCH_PROVIDER_NOTICE,
                                                    title: 'Saving with another scratch provider clears the stored settings of the provider this queue had (EBS size and IOPS, or the FSx for Lustre file system).',
                                                    param_type: 'paragraph',
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            },
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                not_eq: scratchProviderShown(this.state.loaded)
                                                            }
                                                        ]
                                                    }
                                                } as SocaUserInputParamMetadata] : []),
                                                {
                                                    name: 'default_job_params.scratch_storage_size',
                                                    title: 'Scratch size',
                                                    param_type: 'auto',
                                                    data_type: 'memory',
                                                    default: {
                                                        value: 60,
                                                        unit: 'gb'
                                                    },
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'ebs'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.scratch_storage_iops',
                                                    title: 'Scratch provisioned IOPS (gp3)',
                                                    param_type: 'text',
                                                    data_type: 'int',
                                                    default: 3000,
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'ebs'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.existing_fsx',
                                                    title: 'Existing FSx for Lustre',
                                                    description: 'DNS name of the file system, for example fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com. Jobs on this queue that name no FSx for Lustre mount it.',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-existing'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.s3_backend',
                                                    title: 'S3 bucket',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.import_path',
                                                    title: 'Import path',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.export_path',
                                                    title: 'Export path',
                                                    param_type: 'text',
                                                    data_type: 'str',
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.deployment_type',
                                                    title: 'Deployment type',
                                                    param_type: 'select',
                                                    data_type: 'str',
                                                    default: 'scratch_1',
                                                    choices: [
                                                        {
                                                            title: 'SCRATCH_1',
                                                            value: 'scratch_1'
                                                        },
                                                        {
                                                            title: 'SCRATCH_2',
                                                            value: 'scratch_2'
                                                        },
                                                        {
                                                            title: 'PERSISTENT_1',
                                                            value: 'persistent_1'
                                                        },
                                                        {
                                                            title: 'PERSISTENT_2',
                                                            value: 'persistent_2'
                                                        }
                                                    ],
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'fsx_lustre_throughput.persistent_1',
                                                    title: 'Throughput per TiB (MB/s)',
                                                    param_type: 'select',
                                                    data_type: 'int',
                                                    default: '200',
                                                    choices: [
                                                        {
                                                            title: '50',
                                                            value: '50'
                                                        },
                                                        {
                                                            title: '100',
                                                            value: '100'
                                                        },
                                                        {
                                                            title: '200',
                                                            value: '200'
                                                        }
                                                    ],
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            },
                                                            {
                                                                param: 'default_job_params.fsx_lustre.deployment_type',
                                                                eq: 'persistent_1'
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'fsx_lustre_throughput.persistent_2',
                                                    title: 'Throughput per TiB (MB/s)',
                                                    param_type: 'select',
                                                    data_type: 'int',
                                                    default: '125',
                                                    choices: [
                                                        {
                                                            title: '125',
                                                            value: '125'
                                                        },
                                                        {
                                                            title: '250',
                                                            value: '250'
                                                        },
                                                        {
                                                            title: '500',
                                                            value: '500'
                                                        },
                                                        {
                                                            title: '1000',
                                                            value: '1000'
                                                        }
                                                    ],
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            },
                                                            {
                                                                param: 'default_job_params.fsx_lustre.deployment_type',
                                                                eq: 'persistent_2'
                                                            }
                                                        ]
                                                    }
                                                },
                                                {
                                                    name: 'default_job_params.fsx_lustre.size',
                                                    title: 'FSx for Lustre size (GB)',
                                                    param_type: 'auto',
                                                    data_type: 'memory',
                                                    help_text: '1200, 2400, 3600, 7200 or 10800',
                                                    default: {
                                                        value: 1200,
                                                        unit: 'gb'
                                                    },
                                                    when: {
                                                        and: [
                                                            {
                                                                param: 'default_job_params.scratch_provider',
                                                                eq: 'fsx-lustre-new'
                                                            },
                                                            {
                                                                param: 'default_job_params.enable_scratch',
                                                                eq: true
                                                            }
                                                        ]
                                                    }
                                                }
                                            ]
                                        },
                                        {
                                            name: 'metrics',
                                            title: 'Metrics',
                                            params: [
                                                {
                                                    name: 'default_job_params.enable_system_metrics',
                                                    title: 'System metrics',
                                                    param_type: 'confirm',
                                                    data_type: 'bool',
                                                    default: false
                                                }
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }, this.getValues())}
                        wizard={{
                            steps: [],
                            i18nStrings: {
                                stepNumberLabel: (stepNumber: number) => `Step ${stepNumber}`,
                                collapsedStepsLabel: (stepNumber, stepsCount) => `Step ${stepNumber} of ${stepsCount}`,
                                cancelButton: 'Cancel',
                                previousButton: 'Previous',
                                nextButton: 'Next',
                                submitButton: (this.isCreate()) ? 'Create queue profile' : 'Save queue profile',
                                optional: 'optional'
                            }
                        }}
                        reviewStep={{
                            title: 'Review',
                            description: 'Check the profile before you save it.'
                        }}
                        onCancel={() => {
                            this.props.navigate('/soca/queues')
                        }}
                        onSubmit={() => {
                            const queueProfile = this.getWizard().getValues()
                            prepareQueueProfileForSave(queueProfile, this.state.loaded)

                            let invoke
                            if (this.isCreate()) {
                                invoke = (params: any) => this.schedulerAdmin().createQueueProfile(params)
                            } else {
                                invoke = (params: any) => this.schedulerAdmin().updateQueueProfile(params)
                            }

                            return invoke({
                                queue_profile: queueProfile
                            }).then(result => {
                                // a later save in this page compares against what was saved
                                this.setState({loaded: snapshotQueueProfile(result?.queue_profile ?? queueProfile)})
                                this.props.navigate('/soca/queues')
                                return true
                            }, error => {
                                let message: React.ReactNode
                                if (error.payload && error.payload.validation_errors) {
                                    message = (
                                        <div>
                                            <div><Box variant="strong">{error.message}</Box></div>
                                            <ul>{error.payload.validation_errors.results.map((entry: any, index: number) =>
                                                <li key={index}>{entry.message}</li>)}</ul>
                                        </div>
                                    )
                                } else {
                                    message = <div>{error.message}</div>
                                }
                                this.getWizard().setError(error.errorCode, message)
                                return false
                            })
                        }}
                    />
                }/>
        )
    }
}

export default withRouter(HpcUpdateQueueProfile)
