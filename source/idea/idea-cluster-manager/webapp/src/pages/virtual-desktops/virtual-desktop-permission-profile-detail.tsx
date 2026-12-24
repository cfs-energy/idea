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
import {Button, Container, Header, Icon} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import "./desktops.css";
import IdeaAppLayout from "../../components/app-layout/app-layout";
import {AppContext} from "../../common";
import {VirtualDesktopPermission, VirtualDesktopPermissionProfile} from "../../client/data-model";
import VirtualDesktopPermissionProfileForm from "./forms/virtual-desktop-permission-profile-form";
import {VirtualDesktopAdminClient} from "../../client";
import {withRouter} from "../../navigation/navigation-utils";
import {DetailLoadState, DetailLoadStatus} from "./components/detail-load-state";
import VirtualDesktopUtilsClient from "../../client/virtual-desktop-utils-client";

export interface VirtualDesktopPermissionProfileDetailProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

interface VirtualDesktopPermissionProfileDetailState {
    permissionProfile: VirtualDesktopPermissionProfile,
    settings: any
    settingsLoaded: boolean
    showEditPermissionProfileForm: boolean
    loadStatus: DetailLoadStatus
}

class VirtualDesktopPermissionProfileDetail extends Component<VirtualDesktopPermissionProfileDetailProps, VirtualDesktopPermissionProfileDetailState> {
    editPermissionProfileForm: RefObject<VirtualDesktopPermissionProfileForm | null>

    constructor(props: VirtualDesktopPermissionProfileDetailProps) {
        super(props);
        this.editPermissionProfileForm = React.createRef()
        this.state = {
            permissionProfile: {},
            settings: {},
            settingsLoaded: false,
            showEditPermissionProfileForm: false,
            loadStatus: 'loading'
        }
    }

    getProfileID(): string {
        return this.props.params.profile_id
    }

    componentDidMount() {
        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            this.setState({
                settings: settings,
                settingsLoaded: true
            })
        })

        this.loadPermissionProfile()
    }

    loadPermissionProfile = () => {
        this.setState({loadStatus: 'loading'})
        this.getVirtualDesktopUtilsClient().getPermissionProfile({
            profile_id: this.getProfileID()
        }).then(result => {
            this.setState({
                permissionProfile: result.profile!,
                loadStatus: 'ready'
            })
        }).catch(() => {
            this.setState({loadStatus: 'error'})
        })
    }

    buildPermissionProfile() {
        const permissions = this.state.permissionProfile?.permissions ?? []
        const allowed = permissions.filter(permission => permission.enabled).length
        return <Container>
            <h3 className="vd-section-title">Allows <span className="mono">{allowed}</span> of <span className="mono">{permissions.length}</span></h3>
            <ul className="vd-perms" aria-label="Permissions">
                {permissions.map((permission: VirtualDesktopPermission) => <li key={permission.key!} className={permission.enabled ? 'vd-perms__on' : 'vd-perms__off'}>
                    {permission.enabled ? <Icon name="check" ariaLabel="Allowed"/> : <span className="vd-perms__dash" role="img" aria-label="Not allowed">—</span>}
                    <span>{permission.name}</span>
                </li>)}
            </ul>
            <p className="vd-perms__meta">Created <span className="mono vd-nowrap">{clusterDateTime(this.state.permissionProfile.created_on)}</span> · updated <span className="mono vd-nowrap">{clusterDateTime(this.state.permissionProfile.updated_on)}</span></p>
        </Container>
    }

    getVirtualDesktopUtilsClient(): VirtualDesktopUtilsClient {
        return AppContext.get().client().virtualDesktopUtils()
    }

    getVirtualDesktopAdminClient(): VirtualDesktopAdminClient {
        return AppContext.get().client().virtualDesktopAdmin()
    }

    hideEditPermissionProfileForm() {
        this.setState({
            showEditPermissionProfileForm: false
        })
    }

    showEditPermissionProfileForm() {
        this.setState({
            showEditPermissionProfileForm: true
        }, () => {
            this.getEditPermissionProfileForm().showModal()
        })
    }

    getEditPermissionProfileForm(): VirtualDesktopPermissionProfileForm {
        return this.editPermissionProfileForm.current!
    }


    buildHeaderActions() {
        return (
            <Button onClick={() => this.showEditPermissionProfileForm()}>Edit</Button>
        )
    }

    buildDetails() {
        return this.state.settingsLoaded ? this.buildPermissionProfile() : null
    }

    setFlashMessage = (content: React.ReactNode, type: 'success' | 'info' | 'error') => {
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

    buildEditForm() {
        return (
            <VirtualDesktopPermissionProfileForm
                ref={this.editPermissionProfileForm}
                profileToEdit={this.state.permissionProfile}
                onDismiss={() => {
                    this.hideEditPermissionProfileForm()
                }}
                onSubmit={(permissionProfile: VirtualDesktopPermissionProfile) => {
                    return this.getVirtualDesktopAdminClient().updatePermissionProfile({
                            profile: permissionProfile
                        }
                    ).then(response => {
                        this.setFlashMessage(
                            <span key={permissionProfile.profile_id}>Saved {permissionProfile.title || permissionProfile.profile_id}</span>, "success"
                        )
                        this.setState({
                            permissionProfile: response.profile!
                        })
                        return Promise.resolve(true)
                    }).catch(error => {
                        this.getEditPermissionProfileForm().setError(error.errorCode, error.message)
                        return Promise.resolve(false)
                    })
                }}
                editMode={true}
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
                sideNavActivePath={"/virtual-desktop/permission-profiles"}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {
                        text: 'IDEA',
                        href: '#/'
                    },
                    {
                        text: 'Virtual desktop',
                        href: '#/virtual-desktop/sessions'
                    },
                    {
                        text: 'Desktop permissions',
                        href: '#/virtual-desktop/permission-profiles'
                    },
                    {
                        text: this.state.permissionProfile.title ?? 'Permission profile',
                        href: ''
                    }
                ]}
                header={
                    <Header
                        variant={"h1"}
                        description={this.state.loadStatus === 'ready' ? <span className="vd-detail__summary">
                            <span className="mono">{this.state.permissionProfile.profile_id}</span>
                            {this.state.permissionProfile.description && <span>{this.state.permissionProfile.description}</span>}
                        </span> : undefined}
                        actions={this.state.loadStatus === 'ready' && this.buildHeaderActions()}
                    >
                        {this.state.permissionProfile.title ?? 'Permission profile'}
                    </Header>
                }
                contentType={"default"}
                content={
                    <div className="vd-detail-body">
                        {this.state.loadStatus === 'ready'
                            ? this.buildDetails()
                            : <DetailLoadState status={this.state.loadStatus} loadingText="Loading this permission profile" errorText="This permission profile could not be loaded." onRetry={this.loadPermissionProfile}/>}
                        {this.state.showEditPermissionProfileForm && this.buildEditForm()}
                    </div>
                }
            />
        )
    }
}

export default withRouter(VirtualDesktopPermissionProfileDetail)
