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
import {VirtualDesktopBaseOS, VirtualDesktopSoftwareStack, Project, VirtualDesktopTenancy, SocaUserInputChoice} from '../../../client/data-model'
import IdeaForm from "../../../components/form";
import {ProjectsClient} from "../../../client";
import {AppContext} from "../../../common";
import Utils, {isSunsetBaseOs, sunsetReplacementTitle} from "../../../common/utils";
import VirtualDesktopUtilsClient from "../../../client/virtual-desktop-utils-client";
import {asInstanceTypes, sortSizes} from "../desktop-sizes";

export interface VirtualDesktopSoftwareStackEditFormProps {
    softwareStack: VirtualDesktopSoftwareStack
    onDismiss: () => void
    onSubmit: (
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
    ) => Promise<boolean>
}

// A blank date removes the stack's own: left out of the update, the server would keep it.
export function expiryChange(typed: string | undefined, current: string | undefined): {expires_on?: string, clear_expires_on?: boolean} {
    if (typed) return {expires_on: `${typed}T00:00:00Z`};
    return current ? {clear_expires_on: true} : {};
}

export interface VirtualDesktopSoftwareStackEditFormState {
    showModal: boolean
    projectChoices: SocaUserInputChoice[]
    tenancyChoices: SocaUserInputChoice[]
    availableInstanceTypes: SocaUserInputChoice[]
}

class VirtualDesktopSoftwareStackEditForm extends Component<VirtualDesktopSoftwareStackEditFormProps, VirtualDesktopSoftwareStackEditFormState> {
    form: RefObject<IdeaForm | null>

    constructor(props: VirtualDesktopSoftwareStackEditFormProps) {
        super(props);
        this.form = React.createRef()
        this.state = {
            showModal: false,
            projectChoices: [],
            tenancyChoices: [],
            availableInstanceTypes: []
        }
    }
    getForm() {
        return this.form.current!
    }

    hideForm() {
        this.setState({
            showModal: false
        }, () => {
            this.props.onDismiss()
        })
    }

    showModal() {
        this.setState({
            showModal: true
        });
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    getVirtualDesktopUtilsClient(): VirtualDesktopUtilsClient {
        return AppContext.get().client().virtualDesktopUtils()
    }

    componentDidMount() {
        // Automatically show the modal when component mounts
        this.setState({
            showModal: true
        }, () => {
            // Call showModal on the IdeaForm ref after our own state is updated
            if (this.form.current) {
                this.form.current.showModal();

                // Explicitly set field values after form has mounted
                setTimeout(() => {
                    if (this.form.current) {
                        if (this.props.softwareStack?.min_ram?.value) {
                            this.form.current.getFormField('min_ram')?.setValue(this.props.softwareStack.min_ram.value);
                        }
                        if (this.props.softwareStack?.min_storage?.value) {
                            this.form.current.getFormField('min_storage')?.setValue(this.props.softwareStack.min_storage.value);
                        }
                    }
                }, 100); // Short delay to ensure form is ready
            } else {
                console.error('Form ref is not available');
            }
        });

        // Use listProjects instead of getUserProjects to show all projects to admin users
        this.getProjectsClient().listProjects({}).then(result => {
            let projectChoices: SocaUserInputChoice[] = []
            if (result.listing) {
                result.listing.forEach((project: Project) => {
                    projectChoices.push({
                        title: project.title,
                        value: project.project_id,
                        description: project.description
                    })
                })
            }
            this.setState({
                projectChoices: projectChoices
            }, () => {
                this.getForm()?.getFormField('projects')?.setOptions({
                    listing: this.state.projectChoices
                })
            })
        })

        this.setState({
            tenancyChoices: Utils.getTenancyChoices()
        }, () => {
            this.getForm()?.getFormField('launch_tenancy')?.setOptions({
                listing: this.state.tenancyChoices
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
            }, () => {
                this.getForm()?.getFormField('allowed_instance_types')?.setOptions({
                    listing: this.state.availableInstanceTypes
                });
            });
        }).catch((error: unknown) => {
            console.error("Failed to fetch instance types:", error);
        });
    }

    render() {
        // Helper function to extract project IDs
        const getProjectIds = () => {
            let projectIds: string[] = [];
            this.props.softwareStack.projects?.forEach(project => {
                if (project.project_id) {
                    projectIds.push(project.project_id);
                }
            });
            return projectIds;
        };

        return (
            <IdeaForm
                ref={this.form}
                name="edit-software-stack"
                modal={true}
                modalSize="medium"
                title={`Edit software stack: ${this.props.softwareStack.name}`}
                primaryCtaTitle="Save changes"
                values={{
                    ...this.props.softwareStack,
                    launch_tenancy: this.props.softwareStack.launch_tenancy || 'default',
                    projects: getProjectIds()
                }}
                onCancel={() => {
                    this.hideForm()
                }}
                onSubmit={() => {
                    this.getForm().clearError()
                    if (!this.getForm().validate()) {
                        return
                    }

                    if (this.props.softwareStack === undefined) {
                        return
                    }

                    const values = this.getForm().getValues()

                    let projects: Project[] = []
                    values.projects.forEach((project_id: string) => {
                        projects.push({
                            project_id: project_id
                        })
                    })

                    const stack_id = this.props.softwareStack?.stack_id!
                    const base_os = this.props.softwareStack?.base_os!
                    const name = values.name
                    const description = values.description
                    const pool_enabled = values.pool_enabled
                    const pool_asg_name = values.pool_asg_name
                    const launch_tenancy = values.launch_tenancy
                    const ami_id = values.ami_id
                    const allowedInstanceTypes = values.allowed_instance_types || [];
                    const min_ram = values.min_ram;
                    const min_storage = values.min_storage;

                    return this.props.onSubmit(
                        stack_id,
                        base_os,
                        name,
                        description,
                        projects,
                        pool_enabled,
                        pool_asg_name,
                        launch_tenancy,
                        allowedInstanceTypes,
                        ami_id,
                        min_ram,
                        min_storage,
                        (values.owner ?? '').trim(),
                        expiryChange(values.expires_on, this.props.softwareStack?.expires_on),
                        isSunsetBaseOs(base_os) ? Utils.asBoolean(values.allow_sunset_os, false) : undefined
                    ).then(result => {
                        this.hideForm()
                        return Promise.resolve(result)
                    }).catch(error => {
                        this.getForm().setError(error.errorCode, error.message)
                        return Promise.resolve(false)
                    })
                }}
                onFetchOptions={(request) => {
                    if (request.param === 'allowed_instance_types') {
                        // Return the available instance types directly without any filtering
                        return Promise.resolve({
                            listing: this.state.availableInstanceTypes
                        });
                    }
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
                        default: this.props.softwareStack?.name,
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
                        default: this.props.softwareStack?.description,
                        validate: {
                            required: true
                        }
                    },
                    ...(isSunsetBaseOs(this.props.softwareStack?.base_os) ? [{
                        name: 'allow_sunset_os',
                        title: 'Allow new desktops on this older system',
                        description: `${Utils.getOsTitle(this.props.softwareStack.base_os)} is being retired in favor of ${sunsetReplacementTitle(this.props.softwareStack.base_os)}; turning this off stops new desktops without affecting existing ones.`,
                        data_type: 'bool',
                        param_type: 'confirm' as const,
                        default: Boolean(this.props.softwareStack?.allow_sunset_os)
                    }] : []),
                    {
                        name: 'owner',
                        title: 'Owner',
                        description: 'The username who answers for this stack. They get a weekly email when it is near or past its expiry date. Optional.',
                        data_type: 'str',
                        param_type: 'text',
                        default: this.props.softwareStack?.owner,
                        validate: {
                            required: false,
                            regex: '^[A-Za-z0-9._@-]{0,128}$'
                        }
                    },
                    {
                        name: 'expires_on',
                        title: 'Expiry date',
                        description: 'YYYY-MM-DD. Leave empty for no date of its own. Stacks the monthly rebuild feeds do not expire.',
                        data_type: 'str',
                        param_type: 'text',
                        default: this.props.softwareStack?.expires_on?.slice(0, 10),
                        validate: {
                            required: false,
                            regex: '^(\\d{4}-\\d{2}-\\d{2})?$'
                        }
                    },
                    {
                        name: 'ami_id',
                        title: 'AMI ID',
                        description: 'Starts with ami-',
                        help_text: 'AMI ID must start with ami-xxx',
                        data_type: 'str',
                        param_type: 'text',
                        default: this.props.softwareStack?.ami_id
                    },
                    {
                        name: 'min_ram',
                        title: 'Minimum memory (GiB)',
                        description: 'Smallest memory a desktop from this stack may have',
                        data_type: 'int',
                        param_type: 'text',
                        default: this.props.softwareStack?.min_ram?.value,
                        validate: {
                            required: true
                        }
                    },
                    {
                        name: 'min_storage',
                        title: 'Minimum storage (GiB)',
                        description: 'At least the root volume size of the AMI',
                        data_type: 'int',
                        param_type: 'text',
                        default: this.props.softwareStack?.min_storage?.value,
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
                        choices: this.state.tenancyChoices,
                        default: this.props.softwareStack?.launch_tenancy,
                        validate: {
                            required: true
                        }
                    },
                    {
                        name: 'allowed_instance_types',
                        title: 'Allowed instance families and types',
                        description: 'Limit which sizes this stack can use',
                        data_type: 'str',
                        param_type: 'text',
                        multiple: true,
                        default: this.props.softwareStack?.allowed_instance_types || [],
                        help_text: 'You can enter specific instance types (e.g., t3.xlarge) or families (e.g., g4dn, t3). Leave empty to use global settings.',
                        validate: {
                            required: false
                        },
                        dynamic_choices: true
                    },
                ]}/>
        )
    }
    setError(errorCode: string, message: string) {
        this.getForm().setError(errorCode, message)
    }
}

export default VirtualDesktopSoftwareStackEditForm
