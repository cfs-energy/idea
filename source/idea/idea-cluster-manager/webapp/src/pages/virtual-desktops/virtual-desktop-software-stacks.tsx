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
import {ProjectsClient, VirtualDesktopAdminClient} from '../../client'
import {AppContext} from "../../common";
import {TableProps} from "../../ui";
import {formatSize} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import "./desktops.css";
import {ListSummary} from "./components/list-summary";
import IdeaForm from "../../components/form";
import {Project, SocaUserInputChoice, VirtualDesktopBaseOS, VirtualDesktopSoftwareStack, BaseSoftwareStackAmiRefreshResult, VirtualDesktopTenancy} from '../../client/data-model'
import Utils, {isSunsetBaseOs, SUNSET_BASE_OS_LIST, sunsetReplacementTitle} from "../../common/utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {Box, Button, Link, Modal, StatusIndicator, Table, SpaceBetween} from "../../ui";
import VirtualDesktopSoftwareStackEditForm from "./forms/virtual-desktop-software-stack-edit-form";
import {withRouter} from "../../navigation/navigation-utils";
import VirtualDesktopUtilsClient from "../../client/virtual-desktop-utils-client";
import IdeaConfirm from "../../components/modals";
import {asInstanceTypes, sortSizes} from "./desktop-sizes";

export interface VirtualDesktopSoftwareStacksProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface SoftwareStackConfirmModalActionProps {
    actionTitle: string
    onConfirm: () => void
    actionText: string | React.ReactNode
    onCancel: () => void
}

export interface VirtualDesktopSoftwareStacksState {
    softwareStackSelected: boolean
    supportedOsChoices: SocaUserInputChoice[]
    supportedGPUChoices: SocaUserInputChoice[]
    projectChoices: SocaUserInputChoice[]
    tenancyChoices: SocaUserInputChoice[]
    showCreateSoftwareStackForm: boolean
    showEditSoftwareStackForm: boolean
    availableInstanceTypes: SocaUserInputChoice[]
    confirmAction: SoftwareStackConfirmModalActionProps
    selectedSoftwareStack: VirtualDesktopSoftwareStack | undefined
    clonedSoftwareStack: VirtualDesktopSoftwareStack | undefined
    refreshResults: BaseSoftwareStackAmiRefreshResult[] | undefined
    showRefreshResultsModal: boolean
    listed?: VirtualDesktopSoftwareStack[]
}

/** The date is a day, stored as midnight UTC: in the viewer's zone it would be the day before. */
export function expiryDay(value: string): string {
    return new Date(value).toISOString().slice(0, 10)
}

/** A stack the monthly rebuild feeds, or whose image is exempt, has no date. */
/** Base stacks are the stock images every build starts from; their ids are ss-base-<os>-<arch>. */
export function isBaseStack(stack?: VirtualDesktopSoftwareStack): boolean {
    return stack?.stack_id?.startsWith('ss-base-') ?? false
}

/** Why the selected stacks can't be deleted, or undefined when they can: every row is checked, not only the first. */
export function deleteBlockedReason(stacks: VirtualDesktopSoftwareStack[]): string | undefined {
    if (stacks.length === 0) return 'Select a stack first.'
    const base = stacks.filter(isBaseStack)
    if (base.length === 0) return undefined
    return base.length === stacks.length
        ? 'Base stacks are rebuilt from, so they can\'t be deleted.'
        : `Unselect the base stack${base.length > 1 ? 's' : ''} (${base.map(stack => stack.stack_id).join(', ')}), they can't be deleted.`
}

export function isSunsetBlocked(stack: VirtualDesktopSoftwareStack): boolean {
    if (stack.sunset_state !== undefined) return stack.sunset_state === 'blocked'
    return isSunsetBaseOs(stack.base_os) && !stack.allow_sunset_os
}

export function isSunsetAllowed(stack: VirtualDesktopSoftwareStack): boolean {
    if (stack.sunset_state !== undefined) return stack.sunset_state === 'allowed'
    return isSunsetBaseOs(stack.base_os) && Boolean(stack.allow_sunset_os)
}

export function describeStackStatus(stack: VirtualDesktopSoftwareStack) {
    if (stack.enabled === false) {
        return <StatusIndicator type="stopped">Disabled</StatusIndicator>
    }
    if (isSunsetBlocked(stack)) {
        return <StatusIndicator type="warning">No new desktops (being retired)</StatusIndicator>
    }
    if (isSunsetAllowed(stack)) {
        return <StatusIndicator type="success">Enabled (older OS allowed)</StatusIndicator>
    }
    return <StatusIndicator type="success">Enabled</StatusIndicator>
}

export function allowSunsetBlockedReason(stacks: VirtualDesktopSoftwareStack[]): string | undefined {
    if (stacks.length === 0) return 'Select a stack first.'
    if (stacks.some(stack => !isSunsetBaseOs(stack.base_os))) {
        return 'Select only stacks on an operating system being retired.'
    }
    if (stacks.every(stack => Boolean(stack.allow_sunset_os))) {
        return 'New desktops are already allowed on the selected stacks.'
    }
    return undefined
}

export function stopSunsetBlockedReason(stacks: VirtualDesktopSoftwareStack[]): string | undefined {
    if (stacks.length === 0) return 'Select a stack first.'
    if (stacks.some(stack => !isSunsetBaseOs(stack.base_os))) {
        return 'Select only stacks on an operating system being retired.'
    }
    if (stacks.every(stack => !stack.allow_sunset_os)) {
        return 'New desktops are already stopped on the selected stacks.'
    }
    return undefined
}

export function describeSunsetConfirmation(stacks: VirtualDesktopSoftwareStack[]): string {
    const seen = new Set<string>()
    const pairs: string[] = []
    for (const stack of stacks) {
        const os = stack.base_os
        if (os && !seen.has(os) && isSunsetBaseOs(os)) {
            seen.add(os)
            pairs.push(`${Utils.getOsTitle(os)} is being retired in favor of ${sunsetReplacementTitle(os)}.`)
        }
    }
    return pairs.join(' ')
}

export function describeExpiry(stack: VirtualDesktopSoftwareStack) {
    if (!stack.effective_expires_on) {
        return 'Never'
    }
    const day = expiryDay(stack.effective_expires_on)
    switch (stack.expiry_state) {
        case 'expired':
            return <StatusIndicator type="error">Expired {day}</StatusIndicator>
        case 'expiring':
            return <StatusIndicator type="warning">{day}</StatusIndicator>
        default:
            return day
    }
}

const VIRTUAL_DESKTOP_SOFTWARE_STACKS_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<VirtualDesktopSoftwareStack>[
    ] = [
    {
        id: 'name',
        header: 'Name',
        isRowHeader: true,
        cell: e => <a className="vd-row-link" href={`/#/virtual-desktop/software-stacks/${e.stack_id}`}>{e.name}</a>,
        sortingField: 'name'
    },
    {
        id: 'os',
        header: 'Operating system',
        cell: e => Utils.getOsTitle(e.base_os),
        sortingComparator: (a, b) => (a.base_os || '').localeCompare(b.base_os || '')
    },
    {
        id: 'enabled',
        header: 'Status',
        cell: e => describeStackStatus(e),
        sortingComparator: (a, b) => {
            const valueA = a.enabled ? 1 : 0;
            const valueB = b.enabled ? 1 : 0;
            return valueA - valueB;
        }
    },
    {
        id: 'expires',
        header: 'Expires',
        cell: e => e.effective_expires_on ? <span className="mono">{describeExpiry(e)}</span> : <span className="vd-quiet">Never</span>
    },
    {
        id: 'min_ram',
        header: 'Minimum memory',
        align: 'end',
        cell: e => formatSize(e.min_ram?.value, e.min_ram?.unit),
        sortingComparator: (a, b) => {
            const valueA = a.min_ram?.value || 0;
            const valueB = b.min_ram?.value || 0;
            return valueA - valueB;
        }
    },
    {
        id: 'root_volume_size',
        cardHidden: true,
        header: 'Root volume',
        align: 'end',
        cell: e => formatSize(e.min_storage?.value, e.min_storage?.unit),
        sortingComparator: (a, b) => {
            const valueA = a.min_storage?.value || 0;
            const valueB = b.min_storage?.value || 0;
            return valueA - valueB;
        }
    },
    {
        id: 'description',
        cardHidden: true,
        header: 'Description',
        cell: e => <span className="vd-clip" title={e.description}>{e.description}</span>,
        sortingField: 'description'
    },
    {
        id: 'ami_id',
        cardHidden: true,
        header: 'AMI ID',
        cell: e => <span className="mono">{e.ami_id}</span>,
        sortingField: 'ami_id'
    },
    {
        id: 'owner',
        cardHidden: true,
        header: 'Owner',
        hiddenByDefault: true,
        cell: e => e.owner || <span className="vd-quiet">—</span>
    },
    {
        id: 'launch_tenancy',
        cardHidden: true,
        header: 'Tenancy',
        hiddenByDefault: true,
        cell: e => Utils.getFormattedTenancy(e.launch_tenancy),
        sortingComparator: (a, b) => (a.launch_tenancy || '').localeCompare(b.launch_tenancy || '')
    },
    {
        id: 'created_on',
        cardHidden: true,
        hiddenByDefault: true,
        header: 'Created',
        cell: e => <span className="mono">{clusterDateTime(e.created_on)}</span>,
        sortingField: 'created_on',
        sortingComparator: (a, b) => {
            const dateA = a.created_on ? new Date(a.created_on).getTime() : 0;
            const dateB = b.created_on ? new Date(b.created_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

// expired and expiring images first, disabled ones last, so what needs a decision leads the page
export function stackRank(stack: VirtualDesktopSoftwareStack): number {
    if (stack.expiry_state === 'expired') return 0
    if (stack.expiry_state === 'expiring') return 1
    return stack.enabled === false ? 3 : 2
}

export class VirtualDesktopSoftwareStacks extends Component<VirtualDesktopSoftwareStacksProps, VirtualDesktopSoftwareStacksState> {

    listing: RefObject<IdeaListView | null>
    refreshTimer?: ReturnType<typeof setTimeout>
    createSoftwareStackForm: RefObject<IdeaForm | null>
    editSoftwareStackForm: RefObject<VirtualDesktopSoftwareStackEditForm | null>
    softwareStackActionConfirmModal: RefObject<IdeaConfirm | null>

    constructor(props: VirtualDesktopSoftwareStacksProps) {
        super(props);
        this.listing = React.createRef()
        this.createSoftwareStackForm = React.createRef()
        this.editSoftwareStackForm = React.createRef()
        this.softwareStackActionConfirmModal = React.createRef()
        this.state = {
            refreshResults: undefined,
            showRefreshResultsModal: false,
            softwareStackSelected: false,
            supportedOsChoices: [],
            supportedGPUChoices: [],
            projectChoices: [],
            tenancyChoices: [],
            showCreateSoftwareStackForm: false,
            showEditSoftwareStackForm: false,
            availableInstanceTypes: [],
            selectedSoftwareStack: undefined,
            clonedSoftwareStack: undefined,
            confirmAction: {
                actionTitle: '',
                actionText: '',
                onConfirm: () => {},
                onCancel: () => {}
            }
        }
    }

    componentDidMount() {
        this.getVirtualDesktopUtilsClient().listSupportedOS({}).then(result => {
            this.setState({
                supportedOsChoices: Utils.getSupportedOSChoices(result.listing!)
            })
        })
        this.setState({
            tenancyChoices: Utils.getTenancyChoices()
        })

        this.getVirtualDesktopUtilsClient().listSupportedGPUs({}).then(result => {
            this.setState({
                supportedGPUChoices: Utils.getSupportedGPUChoices(result.listing!)
            })
        })

        this.getProjectsClient().listProjects({}).then(result => {
            let projectChoices: SocaUserInputChoice[] = []
            result.listing?.forEach(project => {
                projectChoices.push({
                    title: project.title,
                    value: project.project_id,
                    description: project.description
                })
            })
            this.setState({
                projectChoices: projectChoices
            }, () => {
                this.getCreateSoftwareStackForm()?.getFormField('projects')?.setOptions({
                    listing: this.state.projectChoices
                })
            })
        })

        // Fetch available instance types ordered by the shared newest-first rule
        this.getVirtualDesktopUtilsClient().listAllowedInstanceTypes({}).then((result) => {
            const sorted = sortSizes(asInstanceTypes(result.listing), () => undefined);
            const instanceTypeOptions: SocaUserInputChoice[] = sorted.map((instance) => ({
                title: instance.InstanceType,
                value: instance.InstanceType,
            }));

            this.setState({
                availableInstanceTypes: instanceTypeOptions
            });
        }).catch((error: unknown) => {
            console.error("Failed to fetch instance types:", error);
        });
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    /** Reloads the list once the change has reached it. Nothing runs after the page is left. */
    refreshSoon() {
        clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => this.listing.current?.fetchRecords(), 3000)
    }

    componentWillUnmount() {
        clearTimeout(this.refreshTimer)
    }

    isSelected(): boolean {
        return this.state.softwareStackSelected
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    getVirtualDesktopAdminClient(): VirtualDesktopAdminClient {
        return AppContext.get().client().virtualDesktopAdmin()
    }

    getVirtualDesktopUtilsClient(): VirtualDesktopUtilsClient {
        return AppContext.get().client().virtualDesktopUtils()
    }

    getCreateSoftwareStackForm(): IdeaForm {
        return this.createSoftwareStackForm.current!
    }

    showCreateSoftwareStackForm() {
        this.setState({
            showCreateSoftwareStackForm: true
        }, () => {
            this.getCreateSoftwareStackForm().showModal()
        })
    }

    hideCreateSoftwareStackForm() {
        this.setState({
            showCreateSoftwareStackForm: false,
            clonedSoftwareStack: undefined
        })
    }

    cloneSoftwareStack = () => {
        const selectedStack = this.getSelectedSoftwareStack();
        if (!selectedStack) {
            return;
        }

        // Create a cloned version of the stack with a new name
        this.setState({
            clonedSoftwareStack: selectedStack
        }, () => {
            this.showCreateSoftwareStackForm();

            // Use setTimeout to ensure the form is rendered before we set values
            setTimeout(() => {
                const form = this.getCreateSoftwareStackForm();
                if (form && selectedStack) {
                    // Set default values for the create form from the selected stack
                    form.getFormField('name')?.setValue(`${selectedStack.name} (Clone)`);
                    form.getFormField('description')?.setValue(selectedStack.description);
                    form.getFormField('ami_id')?.setValue(selectedStack.ami_id);
                    form.getFormField('base_os')?.setValue(selectedStack.base_os);
                    form.getFormField('gpu')?.setValue(selectedStack.gpu ?? 'NO_GPU');
                    form.getFormField('root_storage_size')?.setValue(selectedStack.min_storage?.value);
                    form.getFormField('ram_size')?.setValue(selectedStack.min_ram?.value);
                    form.getFormField('projects')?.setValue(selectedStack.projects?.map(p => p.project_id) || []);
                    form.getFormField('launch_tenancy')?.setValue(selectedStack.launch_tenancy);
                    form.getFormField('allowed_instance_types')?.setValue(selectedStack.allowed_instance_types || []);
                }
            }, 100);
        });
    }

    buildCreateSoftwareStackForm() {
        return <IdeaForm
            ref={this.createSoftwareStackForm}
            name="create-software-stack"
            modal={true}
            title={this.state.clonedSoftwareStack ? "Clone software stack" : "Create software stack"}
            primaryCtaTitle={this.state.clonedSoftwareStack ? "Clone stack" : "Create stack"}
            modalSize="medium"
            onSubmit={() => {
                this.getCreateSoftwareStackForm().clearError()
                if (!this.getCreateSoftwareStackForm().validate()) {
                    return
                }
                const values = this.getCreateSoftwareStackForm().getValues()
                if (isSunsetBaseOs(values.base_os) && !Utils.asBoolean(values.allow_sunset_os, false)) {
                    this.getCreateSoftwareStackForm().setError(
                        'INVALID_PARAMS',
                        `${Utils.getOsTitle(values.base_os)} is being retired. Choose ${sunsetReplacementTitle(values.base_os)}, or turn on "Allow new desktops on this older system" to create this stack.`
                    )
                    return
                }
                let projects: Project[] = []
                values.projects.forEach((project_id: string) => {
                    projects.push({
                        project_id: project_id
                    })
                })

                const allowedInstanceTypes = values.allowed_instance_types || [];

                this.getVirtualDesktopAdminClient().createSoftwareStack({
                        software_stack: {
                            name: values.name,
                            description: values.description,
                            ami_id: values.ami_id.toLowerCase().trim(),
                            base_os: values.base_os,
                            allow_sunset_os: isSunsetBaseOs(values.base_os) ? Utils.asBoolean(values.allow_sunset_os, false) : undefined,
                            gpu: values.gpu,
                            min_storage: {
                                value: values.root_storage_size,
                                unit: 'gb'
                            },
                            min_ram: {
                                value: values.ram_size,
                                unit: 'gb'
                            },
                            projects: projects,
                            pool_enabled: values.pool_enabled,
                            pool_asg_name: values.pool_asg_name,
                            launch_tenancy: values.launch_tenancy,
                            allowed_instance_types: allowedInstanceTypes
                        }
                    }
                ).then(() => {
                    this.hideCreateSoftwareStackForm()
                    this.setFlashMessage(
                        <>Software Stack: {values.name}, Create request submitted</>, "success"
                    )
                    // Reset selection and refresh the listing after a short delay
                    this.setState({
                        softwareStackSelected: false,
                        clonedSoftwareStack: undefined
                    }, () => {
                        this.refreshSoon();
                    });
                }).catch(error => {
                    this.getCreateSoftwareStackForm().setError(error.errorCode, error.message)
                })
            }}
            onCancel={() => {
                this.hideCreateSoftwareStackForm()
            }}
            onFetchOptions={(request) => {
                // Nothing needed for allowed_instance_types now that it's a text field
                return Promise.resolve({
                    listing: []
                });
            }}
            params={[
                {
                    name: 'name',
                    title: 'Name',
                    description: 'What people see when they pick a stack',
                    data_type: 'str',
                    param_type: 'text',
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'description',
                    title: 'Description',
                    description: 'One line users see when they pick it',
                    data_type: 'str',
                    param_type: 'text',
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'ami_id',
                    title: 'AMI ID',
                    description: 'Starts with ami-',
                    help_text: 'AMI ID must start with ami-xxx',
                    data_type: 'str',
                    param_type: 'text',
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'base_os',
                    title: 'Operating system',
                    description: 'Operating system of the AMI',
                    data_type: 'str',
                    param_type: 'select',
                    validate: {
                        required: true
                    },
                    default: 'amazonlinux2023',
                    choices: this.state.supportedOsChoices
                },
                {
                    name: 'allow_sunset_os',
                    title: 'Allow new desktops on this older system',
                    description: 'This operating system is being retired; turn this on only if new desktops still need to launch from this stack.',
                    data_type: 'bool',
                    param_type: 'confirm',
                    default: false,
                    when: {
                        param: 'base_os',
                        in: [...SUNSET_BASE_OS_LIST]
                    }
                },
                {
                    name: 'root_storage_size',
                    title: 'Minimum storage (GiB)',
                    description: 'At least the root volume size of the AMI',
                    data_type: 'int',
                    param_type: 'text',
                    default: 10,
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'ram_size',
                    title: 'Minimum memory (GiB)',
                    description: 'Smallest memory a desktop from this stack may have',
                    data_type: 'int',
                    param_type: 'text',
                    default: 4,
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'projects',
                    title: 'Projects',
                    description: 'Projects that can launch this stack',
                    data_type: 'str',
                    param_type: 'select',
                    multiple: true,
                    choices: this.state.projectChoices,
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'launch_tenancy',
                    title: 'Launch tenancy',
                    description: 'Where the instance runs',
                    data_type: 'str',
                    param_type: 'select',
                    multiple: false,
                    choices: this.state.tenancyChoices,
                    default: 'default',
                    validate: {
                        required: true
                    }
                },
                {
                    name: 'gpu',
                    title: 'GPU',
                    description: 'Sets whether desktops from this stack use GPU sizes. Choose None for CPU-only desktops.',
                    data_type: 'str',
                    param_type: 'select',
                    validate: {
                        required: true
                    },
                    default: 'NO_GPU',
                    choices: this.state.supportedGPUChoices
                },
                {
                    name: 'allowed_instance_types',
                    title: 'Allowed instance families and types',
                    description: 'Limit which sizes this stack can use',
                    data_type: 'str',
                    param_type: 'text',
                    multiple: true,
                    help_text: 'You can enter specific instance types (e.g., t3.xlarge) or families (e.g., g4dn, t3). Leave empty to use global settings.',
                    validate: {
                        required: false
                    }
                }
            ]}
        />
    }

    hideEditSoftwareStackForm() {
        this.setState({
            showEditSoftwareStackForm: false
        })
    }

    getActionConfirmModal(): IdeaConfirm {
        return this.softwareStackActionConfirmModal.current!
    }

    getSelectedSoftwareStacks(): VirtualDesktopSoftwareStack[] {
        if (this.getListing() == null) {
            return []
        }
        return this.getListing().getSelectedItems() as VirtualDesktopSoftwareStack[]
    }

    getSelectedSoftwareStack(): VirtualDesktopSoftwareStack | undefined {
        const selectedStacks = this.getSelectedSoftwareStacks();
        return selectedStacks.length > 0 ? selectedStacks[0] : undefined
    }

    refreshBaseStackAmis = () => {
        const selected = this.getSelectedSoftwareStacks();
        const stackIds = selected.map(stack => stack.stack_id).filter((id): id is string => !!id);
        const scopeText = stackIds.length > 0
            ? (<span>the <strong>{stackIds.length}</strong> selected stack{stackIds.length > 1 ? 's' : ''}</span>)
            : (<span>every <strong>ss-base-*</strong> software stack</span>);
        this.setState({
            confirmAction: {
                actionTitle: 'Refresh Base Stack AMIs',
                actionText: (
                    <div>
                        This records the newest vendor AMI for {scopeText} as the base for its next image build. Desktops keep launching from their current image until a new image is built and passes validation on the Images page.
                        Custom and pinned stacks are not touched, and running desktops are unaffected.
                    </div>
                ),
                onConfirm: () => {
                    this.getVirtualDesktopAdminClient().refreshBaseSoftwareStackAmis({
                        stack_ids: stackIds.length > 0 ? stackIds : undefined
                    }).then(result => {
                        this.setState({
                            refreshResults: result.results ?? [],
                            showRefreshResultsModal: true
                        });
                    }).catch(error => {
                        this.setFlashMessage(`Base stack AMI refresh failed: ${error.message}`, 'error');
                    });
                },
                onCancel: () => {
                }
            }
        }, () => {
            this.getActionConfirmModal().show();
        });
    }

    closeRefreshResultsModal = () => {
        const rows = this.state.refreshResults ?? [];
        const updated = rows.filter(r => r.status === 'updated').length;
        const baseUpdated = rows.filter(r => r.status === 'base_updated').length;
        const upToDate = rows.filter(r => r.status === 'up_to_date').length;
        const errors = rows.filter(r => r.status === 'error').length;
        this.setState({
            showRefreshResultsModal: false,
            refreshResults: undefined
        }, () => {
            this.setFlashMessage(`Base stack AMI refresh: ${updated} updated, ${baseUpdated} base updated, ${upToDate} up to date, ${errors} errors`, errors > 0 ? 'warning' : 'success');
            this.getListing().fetchRecords();
        });
    }

    buildRefreshResultsModal() {
        const rows = this.state.refreshResults ?? [];
        const statusType = (status?: string) => status === 'updated' ? 'success' : status === 'base_updated' ? 'info' : status === 'up_to_date' || status === 'unsupported' ? 'stopped' : 'error';
        const statusText = (status?: string) => status === 'updated' ? 'Updated' : status === 'base_updated' ? 'Base updated' : status === 'up_to_date' ? 'Up to date' : status === 'unsupported' ? 'Not available in this partition' : 'Error';
        return (
            <Modal
                visible={this.state.showRefreshResultsModal}
                onDismiss={this.closeRefreshResultsModal}
                header="Base Stack AMI Refresh Results"
                size="large"
                footer={
                    <Box float="right">
                        <Button variant="primary" onClick={this.closeRefreshResultsModal}>Close</Button>
                    </Box>
                }
            >
                <Table
                    items={rows}
                    columnDefinitions={[
                        {id: 'stack_id', header: 'Stack', cell: row => <span className="mono">{row.stack_id}</span>},
                        {id: 'old_ami', header: 'Old AMI', cell: row => row.old_ami ?? '-'},
                        {id: 'new_ami', header: 'New AMI', cell: row => row.new_ami ?? '-'},
                        {id: 'new_base_ami', header: 'New base', cell: row => row.new_base_ami ?? '-'},
                        {id: 'status', header: 'Status', cell: row => <StatusIndicator type={statusType(row.status)}>{statusText(row.status)}</StatusIndicator>},
                        {id: 'message', header: 'Message', cell: row => row.message ?? '-'}
                    ]}
                />
            </Modal>
        )
    }

    extendSoftwareStack = () => {
        const stack = this.getSelectedSoftwareStack()
        if (!stack) {
            return
        }
        this.getVirtualDesktopAdminClient().extendSoftwareStack({
            stack_id: stack.stack_id,
            base_os: stack.base_os
        }).then(response => {
            const day = response.software_stack?.effective_expires_on
            this.setFlashMessage(`${stack.name} now expires ${day ? expiryDay(day) : 'later'}.`, 'success')
            this.getListing().fetchRecords()
        }).catch(error => {
            this.setFlashMessage(`Could not extend ${stack.name}: ${error.message}`, 'error')
        })
    }

    deleteSoftwareStack = () => {
        const selectedSoftwareStacks = this.getSelectedSoftwareStacks();
        if (deleteBlockedReason(selectedSoftwareStacks) !== undefined) {
            return
        }
        if (selectedSoftwareStacks.length === 0) {
            return;
        }

        const plural = selectedSoftwareStacks.length > 1;
        const stackNames = selectedSoftwareStacks.map(stack => stack.name).join(", ");

        this.setState({
            selectedSoftwareStack: selectedSoftwareStacks.length === 1 ? selectedSoftwareStacks[0] : undefined,
            confirmAction: {
                actionTitle: `Delete Software Stack${plural ? 's' : ''}`,
                actionText: (
                    <SpaceBetween size="s">
                        <Box>Are you sure you want to delete the following software stack{plural ? 's' : ''}: <strong>{stackNames}</strong>?</Box>
                        <Box>This will <strong>permanently delete</strong> the software stack{plural ? 's' : ''} and {plural ? 'they' : 'it'} will no longer be available for launching virtual desktops.</Box>
                    </SpaceBetween>
                ),
                onConfirm: () => {
                    // Create an array of software stacks with just the necessary fields for deletion
                    const stacksToDelete = selectedSoftwareStacks.map(stack => ({
                        stack_id: stack.stack_id,
                        base_os: stack.base_os
                    }));

                    let requestPayload;
                    if (stacksToDelete.length === 1) {
                        // For a single stack, use software_stack to increase compatibility
                        requestPayload = {
                            software_stack: stacksToDelete[0]
                        };
                    } else {
                        // For multiple stacks, use software_stacks array
                        requestPayload = {
                            software_stacks: stacksToDelete
                        };
                    }

                    this.getVirtualDesktopAdminClient().deleteSoftwareStack(requestPayload)
                        .then(response => {
                            // Determine success count from the response
                            let successCount = 0;
                            if (response.success_list && response.success_list.length > 0) {
                                successCount = response.success_list.length;
                            } else if (response.software_stacks && response.software_stacks.length > 0) {
                                successCount = response.software_stacks.length;
                            } else if (response.software_stack) {
                                successCount = 1;
                            } else if (response.success) {
                                // If we know it was successful but don't have details, use original selection count
                                successCount = stacksToDelete.length;
                            }

                            // Determine failure count
                            const failedCount = response.failed_list ? response.failed_list.length : 0;

                            if (response.success) {
                                if (failedCount === 0) {
                                    // All stacks deleted successfully
                                    this.setFlashMessage(
                                        <>Successfully deleted {successCount} software stack{successCount !== 1 ? 's' : ''}</>,
                                        'success'
                                    );
                                } else if (successCount === 0) {
                                    // All stacks failed to delete
                                    this.setFlashMessage(
                                        <>Failed to delete any software stacks.</>,
                                        'error'
                                    );
                                } else {
                                    // Some stacks deleted, some failed
                                    this.setFlashMessage(
                                        <>Deleted {successCount} stack{successCount !== 1 ? 's' : ''}, but failed to delete {failedCount} stack{failedCount !== 1 ? 's' : ''}</>,
                                        'warning'
                                    );
                                }

                                // Reset selection and refresh the listing after a short delay
                                this.setState({
                                    softwareStackSelected: false
                                }, () => {
                                    this.refreshSoon();
                                });
                            } else {
                                this.setFlashMessage(
                                    <>Failed to delete software stack{plural ? 's' : ''}: {response.software_stack?.failure_reason || 'Unknown error'}</>,
                                    'error'
                                );
                            }
                        })
                        .catch(error => {
                            this.setFlashMessage(
                                <>Error deleting software stack{plural ? 's' : ''}: {error.message}</>,
                                'error'
                            );
                        });
                },
                onCancel: () => {
                    this.setState({
                        selectedSoftwareStack: undefined
                    });
                }
            }
        }, () => {
            this.getActionConfirmModal().show();
        });
    }

    setFlashMessage = (content: React.ReactNode, type: 'success' | 'info' | 'error' | 'warning') => {
        this.props.onFlashbarChange({
            items: [
                {
                    content: content,
                    dismissible: true,
                    type: type
                }
            ]
        })
    }

    showEditSoftwareStackForm() {
        this.setState({
            showEditSoftwareStackForm: true
        }, () => {
            this.getEditSoftwareStackForm().showModal()
        })
    }

    getEditSoftwareStackForm() {
        return this.editSoftwareStackForm.current!
    }

    buildEditSoftwareStackForm() {
        return (
            <VirtualDesktopSoftwareStackEditForm
                ref={this.editSoftwareStackForm}
                softwareStack={this.getSelectedSoftwareStack()!}
                onSubmit={
                (
                    stack_id: string,
                    base_os: VirtualDesktopBaseOS,
                    name: string,
                    description: string,
                    projects: Project[],
                    pool_enabled: boolean,
                    pool_asg_name: string,
                    launch_tenancy: VirtualDesktopTenancy,
                    allowed_instance_types?: string[],
                    ami_id?: string,
                    min_ram?: number,
                    min_storage?: number,
                    owner?: string,
                    expiry?: {expires_on?: string, clear_expires_on?: boolean},
                    allow_sunset_os?: boolean
                ) => {
                    return this.getVirtualDesktopAdminClient().updateSoftwareStack({
                            software_stack: {
                                stack_id: stack_id,
                                base_os: base_os,
                                name: name,
                                description: description,
                                projects: projects,
                                pool_enabled: pool_enabled,
                                pool_asg_name: pool_asg_name,
                                launch_tenancy: launch_tenancy,
                                allowed_instance_types: allowed_instance_types,
                                ami_id: ami_id,
                                owner: owner,
                                ...expiry,
                                ...(allow_sunset_os !== undefined ? {allow_sunset_os} : {}),
                                min_ram: min_ram ? {
                                    value: min_ram,
                                    unit: 'gb'
                                } : undefined,
                                min_storage: min_storage ? {
                                    value: min_storage,
                                    unit: 'gb'
                                } : undefined
                            }
                        }
                    ).then(_ => {
                        this.setFlashMessage(
                            <>Software Stack: {name}, Edit request submitted</>, "success"
                        )
                        // Clear selection and properly refresh the list
                        this.hideEditSoftwareStackForm();
                        this.setState({
                            softwareStackSelected: false
                        }, () => {
                            this.refreshSoon();
                        });
                        return Promise.resolve(true)
                    }).catch(error => {
                        this.props.onFlashbarChange({
                            items: [
                                {
                                    type: 'error',
                                    content: `Failed to update software stack: ${error.message}`,
                                    dismissible: true
                                }
                            ]
                        })
                        return Promise.resolve(false)
                    })
                }}
                onDismiss={() => {
                    this.hideEditSoftwareStackForm()
                    this.setState({
                        softwareStackSelected: false
                    }, () => {
                        this.refreshSoon();
                    });
                }}
            />
        )
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Software stacks"
                preferencesKey={'software-stack'}
                showPreferences={true}
                description="What desktops launch from: an operating system image, its software and the smallest size it needs."
                selectionType="multi"
                primaryAction={{
                    id: 'create-software-stack',
                    text: 'Create software stack',
                    onClick: () => {
                        this.showCreateSoftwareStackForm()
                    }
                }}
                secondaryActionsDisabled={false}
                secondaryActions={[
                    {
                        id: 'refresh-base-stack-amis',
                        text: 'Refresh base stack AMIs',
                        onClick: this.refreshBaseStackAmis
                    },
                    {
                        id: 'edit-software-stack',
                        text: 'Edit stack',
                        disabled: !this.isSelected() || this.getSelectedSoftwareStacks().length > 1,
                        disabledReason: this.getSelectedSoftwareStacks().length > 1 ? 'Select only one stack to edit' : undefined,
                        onClick: () => {
                            this.setState({
                                    showEditSoftwareStackForm: true
                                }, () => {
                                    this.showEditSoftwareStackForm()
                                }
                            )
                        }
                    },
                    {
                        id: 'extend-software-stack',
                        text: 'Extend expiry',
                        disabled: this.getSelectedSoftwareStacks().length !== 1 || !this.getSelectedSoftwareStack()?.effective_expires_on,
                        disabledReason: 'Select one stack that has an expiry date',
                        onClick: this.extendSoftwareStack
                    },
                    {
                        id: 'clone-software-stack',
                        text: 'Clone stack',
                        disabled: !this.isSelected() || this.getSelectedSoftwareStacks().length > 1,
                        disabledReason: this.getSelectedSoftwareStacks().length > 1 ? 'Select only one stack to clone' : undefined,
                        onClick: this.cloneSoftwareStack
                    },
                    {
                        id: 'toggle-software-stack',
                        text: this.getToggleActionText(),
                        disabled: !this.isSelected(),
                        onClick: this.toggleSoftwareStackEnabled
                    },
                    {
                        id: 'allow-sunset-desktops',
                        text: 'Allow new desktops',
                        disabled: allowSunsetBlockedReason(this.getSelectedSoftwareStacks()) !== undefined,
                        disabledReason: allowSunsetBlockedReason(this.getSelectedSoftwareStacks()),
                        onClick: this.allowSunsetNewDesktops
                    },
                    {
                        id: 'stop-sunset-desktops',
                        text: 'Stop new desktops',
                        disabled: stopSunsetBlockedReason(this.getSelectedSoftwareStacks()) !== undefined,
                        disabledReason: stopSunsetBlockedReason(this.getSelectedSoftwareStacks()),
                        onClick: this.stopSunsetNewDesktops
                    },
                    {
                        id: 'delete-software-stack',
                        text: this.getDeleteActionText(),
                        disabled: deleteBlockedReason(this.getSelectedSoftwareStacks()) !== undefined,
                        disabledReason: deleteBlockedReason(this.getSelectedSoftwareStacks()),
                        onClick: this.deleteSoftwareStack
                    }
                ]}
                showPaginator={true}
                showFilters={true}
                filterType="select"
                serverSort={{columns: {created_on: 'created_on'}, defaultColumn: 'created_on', defaultDescending: true}}
                selectFilters={[
                    {
                        name: '$all',
                    },
                    {
                        name: 'base_os',
                        choices: [
                            {
                                title: 'Any OS',
                                value: ''
                            },
                            {
                                title: 'Amazon Linux 2023',
                                value: 'amazonlinux2023'
                            },
                            {
                                title: 'Amazon Linux 2',
                                value: 'amazonlinux2'
                            },
                            {
                                title: 'Windows 2019',
                                value: 'windows2019'
                            },
                            {
                                title: 'Windows 2022',
                                value: 'windows2022'
                            },
                            {
                                title: 'Windows 2025',
                                value: 'windows2025'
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
                            },
                            {
                                title: 'Ubuntu 26.04',
                                value: 'ubuntu2604'
                            }
                        ]
                    }
                ]}
                onFilter={(filters) => {
                    return filters
                }}
                onRefresh={() => {
                    this.setState({
                        softwareStackSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        softwareStackSelected: true
                    })
                }}
                onFetchRecords={() => {
                    const sortBy = this.getListing().getSortBy()
                    return this.getVirtualDesktopAdminClient().listSoftwareStacks({
                        disabled_also: true,
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator(),
                        sort_by: sortBy
                    }).then(result => {
                        if (!sortBy || sortBy.order !== 'asc') result.listing = [...(result.listing ?? [])].sort((a, b) => stackRank(a) - stackRank(b))
                        return result
                    })
                }}
                onRecordsFetched={listing => this.setState({listed: listing})}
                columnDefinitions={VIRTUAL_DESKTOP_SOFTWARE_STACKS_TABLE_COLUMN_DEFINITIONS}
            />
        )
    }

    buildActionConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.softwareStackActionConfirmModal}
                title={this.state.confirmAction.actionTitle}
                onConfirm={this.state.confirmAction.onConfirm}
                onCancel={this.state.confirmAction.onCancel}
                dangerConfirm={true}
            >
                {this.state.confirmAction.actionText}
            </IdeaConfirm>
        );
    }

    toggleSoftwareStackEnabled = () => {
        const selectedSoftwareStacks = this.getSelectedSoftwareStacks();
        if (selectedSoftwareStacks.length === 0) {
            return;
        }

        // Determine if we're enabling or disabling based on the first selected stack
        // Default to disabling (setting enabled=false) if stacks have mixed states
        const allEnabled = selectedSoftwareStacks.every(stack => stack.enabled);
        const newEnabledState = !allEnabled;
        const action = newEnabledState ? 'enable' : 'disable';
        const plural = selectedSoftwareStacks.length > 1;
        const stackNames = selectedSoftwareStacks.map(stack => stack.name).join(", ");

        this.setState({
            confirmAction: {
                actionTitle: `${action.charAt(0).toUpperCase() + action.slice(1)} Software Stack${plural ? 's' : ''}`,
                actionText: (
                    <div>
                        Are you sure you want to {action} the following software stack{plural ? 's' : ''}: <strong>{stackNames}</strong>?
                    </div>
                ),
                onConfirm: () => {
                    // Process each stack individually
                    const promises = selectedSoftwareStacks.map(softwareStack => {
                        return this.getVirtualDesktopAdminClient().updateSoftwareStack({
                            // status only: the controller changes nothing else, so a stale row cannot overwrite the stack
                            software_stack: {
                                stack_id: softwareStack.stack_id,
                                base_os: softwareStack.base_os,
                                enabled: newEnabledState
                            }
                        });
                    });

                    Promise.all(promises)
                        .then(() => {
                            this.setFlashMessage(
                                <>Successfully {action}d {selectedSoftwareStacks.length} software stack{plural ? 's' : ''}</>,
                                "success"
                            );
                            // Reset selection and refresh the listing after a short delay
                            this.setState({
                                softwareStackSelected: false
                            }, () => {
                                this.refreshSoon();
                            });
                        })
                        .catch(error => {
                            this.setFlashMessage(
                                <>Error {action}ing software stack{plural ? 's' : ''}: {error.message}</>,
                                "error"
                            );
                        });
                },
                onCancel: () => {
                    // No action needed
                }
            }
        }, () => {
            this.getActionConfirmModal().show();
        });
    }

    getToggleActionText(): string {
        const selectedStacks = this.getSelectedSoftwareStacks();
        if (selectedStacks.length === 0) {
            return 'Enable/Disable Stack';
        }

        const allEnabled = selectedStacks.every(stack => stack.enabled);
        const action = allEnabled ? 'Disable' : 'Enable';
        const plural = selectedStacks.length > 1 ? 's' : '';

        return `${action} Stack${plural}`;
    }

    applySunsetOverride = (selectedSoftwareStacks: VirtualDesktopSoftwareStack[], allow: boolean) => {
        const plural = selectedSoftwareStacks.length > 1;
        const promises = selectedSoftwareStacks.map(softwareStack => {
            return this.getVirtualDesktopAdminClient().updateSoftwareStack({
                // status only: the controller changes nothing else
                software_stack: {
                    stack_id: softwareStack.stack_id,
                    base_os: softwareStack.base_os,
                    allow_sunset_os: allow
                }
            });
        });

        Promise.all(promises)
            .then(() => {
                this.setFlashMessage(
                    allow
                        ? <>Allowed new desktops on {selectedSoftwareStacks.length} software stack{plural ? 's' : ''}</>
                        : <>Stopped new desktops on {selectedSoftwareStacks.length} software stack{plural ? 's' : ''}</>,
                    'success'
                );
                this.setState({
                    softwareStackSelected: false
                }, () => {
                    this.refreshSoon();
                });
            })
            .catch(error => {
                this.setFlashMessage(
                    <>Error updating software stack{plural ? 's' : ''}: {error.message}</>,
                    'error'
                );
            });
    }

    allowSunsetNewDesktops = () => {
        const selectedSoftwareStacks = this.getSelectedSoftwareStacks();
        if (allowSunsetBlockedReason(selectedSoftwareStacks) !== undefined) {
            return;
        }
        const plural = selectedSoftwareStacks.length > 1;
        const stackNames = selectedSoftwareStacks.map(stack => stack.name).join(', ');
        const osSummary = describeSunsetConfirmation(selectedSoftwareStacks);
        this.setState({
            confirmAction: {
                actionTitle: 'Allow new desktops',
                actionText: (
                    <SpaceBetween size="s">
                        <Box>{osSummary}</Box>
                        <Box>Allow new desktops on {plural ? 'these software stacks' : 'this software stack'}: <strong>{stackNames}</strong>?</Box>
                    </SpaceBetween>
                ),
                onConfirm: () => this.applySunsetOverride(selectedSoftwareStacks, true),
                onCancel: () => {}
            }
        }, () => {
            this.getActionConfirmModal().show();
        });
    }

    stopSunsetNewDesktops = () => {
        const selectedSoftwareStacks = this.getSelectedSoftwareStacks();
        if (stopSunsetBlockedReason(selectedSoftwareStacks) !== undefined) {
            return;
        }
        this.applySunsetOverride(selectedSoftwareStacks, false);
    }

    getDeleteActionText(): string {
        const selectedStacks = this.getSelectedSoftwareStacks();
        if (selectedStacks.length === 0) {
            return 'Delete Stack';
        }

        const plural = selectedStacks.length > 1 ? 's' : '';
        return `Delete Stack${plural}`;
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
                        text: 'Images and applications',
                        href: '#/virtual-desktop/software-stacks'
                    },
                    {
                        text: 'Software stacks',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.state.showCreateSoftwareStackForm && this.buildCreateSoftwareStackForm()}
                        {this.state.showEditSoftwareStackForm && this.buildEditSoftwareStackForm()}
                        {this.buildActionConfirmModal()}
                        {this.buildRefreshResultsModal()}
                        {this.state.listed && this.state.listed.length > 0 && <ListSummary label="Software stacks" parts={[
                            {label: 'Expired', tone: 'danger', count: this.state.listed.filter(stack => stack.expiry_state === 'expired').length},
                            {label: 'Expiring soon', tone: 'warn', count: this.state.listed.filter(stack => stack.expiry_state === 'expiring').length},
                            // enabled is only news when something is not
                            {label: 'Enabled', tone: 'ok', count: this.state.listed.some(stack => stack.enabled === false) ? this.state.listed.filter(stack => stack.enabled !== false).length : 0},
                            {label: 'Disabled', tone: 'muted', count: this.state.listed.filter(stack => stack.enabled === false).length}
                        ]}/>}
                        {this.buildListing()}
                    </div>
                }/>
        )
    }
}

export default withRouter(VirtualDesktopSoftwareStacks)
