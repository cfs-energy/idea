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
import {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {Button, ColumnLayout, Container, Header, Link, formatSize} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import "./desktops.css";
import IdeaAppLayout from "../../components/app-layout/app-layout";
import {KeyValue} from "../../components/key-value";
import {AppContext} from "../../common";
import {Project, VirtualDesktopBaseOS, VirtualDesktopSoftwareStack, VirtualDesktopTenancy} from "../../client/data-model";
import Utils, {isSunsetBaseOs, sunsetReplacementTitle} from "../../common/utils";
import VirtualDesktopSoftwareStackEditForm from "./forms/virtual-desktop-software-stack-edit-form";
import {describeExpiry, describeStackStatus} from "./virtual-desktop-software-stacks";
import {VirtualDesktopAdminClient} from "../../client";
import {withRouter} from "../../navigation/navigation-utils";
import {DetailLoadState, DetailLoadStatus} from "./components/detail-load-state";
import {sessionsHref} from "./virtual-desktop-dashboard";

export interface VirtualDesktopSoftwareStackDetailProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

interface VirtualDesktopSoftwareStackDetailState {
    softwareStack: VirtualDesktopSoftwareStack
    showEditSoftwareStackForm: boolean
    loadStatus: DetailLoadStatus
    // desktops launched from it; undefined until read, or when it could not be
    inUse?: number
}

class VirtualDesktopSoftwareStackDetail extends Component<VirtualDesktopSoftwareStackDetailProps, VirtualDesktopSoftwareStackDetailState> {

    editStackForm: RefObject<VirtualDesktopSoftwareStackEditForm | null>

    constructor(props: VirtualDesktopSoftwareStackDetailProps) {
        super(props);
        this.editStackForm = React.createRef()
        this.state = {
            softwareStack: {},
            showEditSoftwareStackForm: false,
            loadStatus: 'loading'
        }

        // Bind methods
        this.handleEditClick = this.handleEditClick.bind(this);
    }

    getSoftwareStackId(): string {
        return this.props.params.software_stack_id
    }

    getVirtualDesktopAdminClient(): VirtualDesktopAdminClient {
        return AppContext.get().client().virtualDesktopAdmin()
    }

    componentDidMount() {
        this.loadSoftwareStack()
    }

    loadSoftwareStack = () => {
        this.setState({loadStatus: 'loading'})
        AppContext.get().client().virtualDesktopAdmin().getSoftwareStackInfo({
            stack_id: this.getSoftwareStackId()
        }).then(result => {
            this.setState({
                softwareStack: result.software_stack!,
                loadStatus: 'ready'
            })
            this.getVirtualDesktopAdminClient().listSessions({filters: [{key: 'stack_id', value: [this.getSoftwareStackId()]}], paginator: {page_size: 1}})
                .then(sessions => this.setState({inUse: sessions.paginator?.total ?? sessions.listing?.length}))
                .catch(() => undefined)
        }).catch(() => {
            this.setState({loadStatus: 'error'})
        })
    }

    buildProjectsDetails() {
        const projects = this.state.softwareStack.projects ?? []
        if (!projects.length) return <span className="vd-quiet">No project yet, so nobody can launch it</span>
        return <ul className="vd-chips" aria-label="Projects">
            {projects.map(project => <li key={project.project_id ?? project.name} className="vd-chips__item" title={project.name}>{project.title || project.name}</li>)}
        </ul>
    }

    // Handler for edit button click
    handleEditClick() {
        // First ensure form is visible
        this.setState({
            showEditSoftwareStackForm: true
        }, () => {
            // Then wait a tick for the form to render and get its ref
            setTimeout(() => {
                if (this.editStackForm.current) {
                    this.editStackForm.current.showModal();
                } else {
                    console.error("Form ref is not available after state update and timeout");
                }
            }, 0);
        });
    }

    buildHeaderActions() {
        return (
            <Button onClick={this.handleEditClick}>Edit</Button>
        )
    }

    buildDetails() {
        const stack = this.state.softwareStack
        const tenancy = Utils.getFormattedTenancy(stack.launch_tenancy)
        return <Container>
            <div className="vd-stack">
                <section aria-labelledby="vd-stack-needs">
                    <h3 id="vd-stack-needs" className="vd-section-title">What it needs</h3>
                    <ColumnLayout variant="text-grid" columns={4} className="vd-stack__grid vd-stack__grid--4">
                        <KeyValue title="Minimum storage" value={formatSize(stack.min_storage?.value, stack.min_storage?.unit)} mono/>
                        <KeyValue title="Minimum memory" value={formatSize(stack.min_ram?.value, stack.min_ram?.unit)} mono/>
                        <KeyValue title="GPU" value={!stack.gpu || stack.gpu === 'NO_GPU' ? 'None' : stack.gpu}/>
                        <KeyValue title="Architecture" value={stack.architecture}/>
                    </ColumnLayout>
                </section>
                <section aria-labelledby="vd-stack-who">
                    <h3 id="vd-stack-who" className="vd-section-title">Who can launch it, and on what</h3>
                    <ColumnLayout variant="text-grid" columns={2}>
                        <KeyValue title="Projects" value={this.buildProjectsDetails()} type="react-node"/>
                        <KeyValue title="Allowed instance types" value={this.formatAllowedInstanceTypes()} type="react-node"/>
                    </ColumnLayout>
                </section>
                <section aria-labelledby="vd-stack-image">
                    <h3 id="vd-stack-image" className="vd-section-title">Image</h3>
                    <ColumnLayout variant="text-grid" columns={3} className="vd-stack__grid vd-stack__grid--3">
                        <KeyValue title="AMI ID" value={stack.ami_id} clipboard={true}/>
                        <KeyValue title="Stack ID" value={stack.stack_id} clipboard={true}/>
                        <KeyValue title="Owner" value={stack.owner || '—'}/>
                        <KeyValue title="Expires" value={describeExpiry(stack)}/>
                        {isSunsetBaseOs(stack.base_os) && (
                            <KeyValue
                                title="New desktops on this older system"
                                value={stack.allow_sunset_os ? 'Allowed' : `Blocked — use ${sunsetReplacementTitle(stack.base_os)}`}
                            />
                        )}
                        <KeyValue title="Tenancy" value={tenancy}/>
                        <KeyValue title="Created" value={clusterDateTime(stack.created_on)} mono/>
                    </ColumnLayout>
                </section>
            </div>
        </Container>
    }

    formatAllowedInstanceTypes() {
        const types = this.state.softwareStack.allowed_instance_types ?? []
        // no list of its own: the cluster's allow list applies, which settings lists with each type's state
        if (!types.length) return <Link href="#/virtual-desktop/settings/desktop-lifecycle">Every type the cluster offers</Link>
        return <ul className="vd-chips" aria-label="Allowed instance types">
            {types.map(type => <li key={type} className="vd-chips__item mono">{type}</li>)}
        </ul>
    }

    render() {
        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                sideNavActivePath={"/virtual-desktop/software-stacks"}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {
                        text: 'IDEA',
                        href: '#/'
                    },
                    {
                        text: 'Virtual desktop',
                        href: '#/virtual-desktop/software-stacks'
                    },
                    {
                        text: 'Software stacks',
                        href: '#/virtual-desktop/software-stacks'
                    },
                    {
                        text: this.state.softwareStack.name ?? 'Software stack',
                        href: ''
                    }
                ]}
                header={
                    <Header
                        variant={"h1"}
                        description={this.state.loadStatus === 'ready' ? <span className="vd-detail__summary">
                            {describeStackStatus(this.state.softwareStack)}
                            <span>{Utils.getOsTitle(this.state.softwareStack.base_os)}</span>
                            {this.state.inUse !== undefined && <Link href={sessionsHref({stack_id: this.getSoftwareStackId()})}>
                                {this.state.inUse === 1 ? '1 desktop uses it' : `${this.state.inUse} desktops use it`}</Link>}
                            {this.state.softwareStack.description && <span>{this.state.softwareStack.description}</span>}
                        </span> : undefined}
                        actions={this.state.loadStatus === 'ready' && this.buildHeaderActions()}
                    >
                        {this.state.softwareStack.name ?? 'Software stack'}
                    </Header>
                }
                contentType={"default"}
                content={
                    <div className="vd-detail-body">
                        {this.state.loadStatus === 'ready'
                            ? this.buildDetails()
                            : <DetailLoadState status={this.state.loadStatus} loadingText="Loading this software stack" errorText="This software stack could not be loaded." onRetry={this.loadSoftwareStack}/>}
                        {this.state.showEditSoftwareStackForm &&
                            <VirtualDesktopSoftwareStackEditForm
                                ref={this.editStackForm}
                                softwareStack={this.state.softwareStack}
                                onSubmit={(stack_id: string, base_os: VirtualDesktopBaseOS, name: string, description: string, projects: Project[], pool_enabled: boolean, pool_asg_name: string, launch_tenancy: VirtualDesktopTenancy, allowed_instance_types?: string[], ami_id?: string, min_ram?: number, min_storage?: number, owner?: string, expiry?: {expires_on?: string, clear_expires_on?: boolean}, allow_sunset_os?: boolean) => {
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
                                                } : this.state.softwareStack.min_ram,
                                                min_storage: min_storage ? {
                                                    value: min_storage,
                                                    unit: 'gb'
                                                } : this.state.softwareStack.min_storage
                                            }
                                        }
                                    ).then(response => {
                                        this.setState({
                                            softwareStack: response.software_stack!,
                                            showEditSoftwareStackForm: false
                                        })
                                        return Promise.resolve(true)
                                    }).catch(error => {
                                        if (this.editStackForm.current) {
                                            this.editStackForm.current.setError(error.errorCode, error.message)
                                        }
                                        return Promise.resolve(false)
                                    })
                                }}
                                onDismiss={() => {
                                    this.setState({ showEditSoftwareStackForm: false })
                                }}
                            />
                        }
                    </div>
                }
            />
        )
    }
}

export default withRouter(VirtualDesktopSoftwareStackDetail)
