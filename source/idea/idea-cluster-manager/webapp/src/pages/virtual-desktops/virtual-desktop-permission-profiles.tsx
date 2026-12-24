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
import {VirtualDesktopAdminClient} from '../../client'
import {AppContext} from "../../common";
import {TableProps} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import "./desktops.css";
import {ListSummary} from "./components/list-summary";
import {VirtualDesktopPermission, VirtualDesktopPermissionProfile} from '../../client/data-model'
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {ButtonDropdown, Link} from "../../ui";
import VirtualDesktopPermissionProfileForm from "./forms/virtual-desktop-permission-profile-form";
import {withRouter} from "../../navigation/navigation-utils";
import VirtualDesktopUtilsClient from "../../client/virtual-desktop-utils-client";

export interface VirtualDesktopPermissionProfilesProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface VirtualDesktopPermissionProfilesState {
    editing?: VirtualDesktopPermissionProfile
    listed?: VirtualDesktopPermissionProfile[]
    showCreatePermissionProfileForm: boolean
    showEditPermissionProfileForm: boolean
    base_permissions: VirtualDesktopPermission[]
    settings: any
}

const allowed = (profile: VirtualDesktopPermissionProfile) => (profile.permissions ?? []).filter(permission => permission.enabled).length

const VIRTUAL_DESKTOP_PERMISSION_PROFILE_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<VirtualDesktopPermissionProfile>[] = [
    {
        id: 'title',
        header: 'Profile',
        isRowHeader: true,
        cell: e => <a className="vd-row-link" href={`/#/virtual-desktop/permission-profiles/${e.profile_id}`}>{e.title || e.profile_id}</a>,
        sortingField: 'title'
    },
    {
        id: 'allows',
        header: 'Allows',
        align: 'end',
        // least to most: the order a share should be chosen in
        cell: e => e.permissions?.length ? <span>{allowed(e)} of {e.permissions.length}</span> : <span className="vd-quiet">—</span>,
        sortingComparator: (a, b) => allowed(a) - allowed(b)
    },
    {
        id: 'description',
        header: 'Description',
        // the description takes the spare width, so the short name and count stay together
        grow: true,
        cell: e => e.description,
        sortingField: 'description'
    },
    {
        id: 'profile_id',
        header: 'Profile ID',
        cardHidden: true,
        cell: e => <span className="mono">{e.profile_id}</span>,
        sortingField: 'profile_id'
    },
    {
        id: 'created_on',
        header: 'Created',
        cardHidden: true,
        hiddenByDefault: true,
        cell: e => <span className="mono">{clusterDateTime(e.created_on)}</span>,
        sortingComparator: (a, b) => {
            const dateA = a.created_on ? new Date(a.created_on).getTime() : 0;
            const dateB = b.created_on ? new Date(b.created_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

// "1 gives full control", "2 give full control"
const fullControl = (listed: VirtualDesktopPermissionProfile[]) => {
    const count = listed.filter(profile => profile.permissions?.length && allowed(profile) === profile.permissions.length).length
    return {label: count === 1 ? 'Gives full control' : 'Give full control', tone: 'muted' as const, count}
}

class VirtualDesktopPermissionProfiles extends Component<VirtualDesktopPermissionProfilesProps, VirtualDesktopPermissionProfilesState> {
    listing: RefObject<IdeaListView | null>
    createPermissionProfileForm: RefObject<VirtualDesktopPermissionProfileForm | null>
    editPermissionProfileForm: RefObject<VirtualDesktopPermissionProfileForm | null>

    constructor(props: VirtualDesktopPermissionProfilesProps) {
        super(props);
        this.listing = React.createRef()
        this.createPermissionProfileForm = React.createRef()
        this.editPermissionProfileForm = React.createRef()
        this.state = {
            showCreatePermissionProfileForm: false,
            showEditPermissionProfileForm: false,
            base_permissions: [],
            settings: {}
        }

    }

    componentDidMount() {
        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            this.setState({
                settings: settings
            })
        })

        this.getVirtualDesktopUtilsClient().getBasePermissions({}).then(response => {
            this.setState({
                base_permissions: response.permissions!
            })
        })
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getVirtualDesktopUtilsClient(): VirtualDesktopUtilsClient {
        return AppContext.get().client().virtualDesktopUtils()
    }

    getVirtualDesktopAdminClient(): VirtualDesktopAdminClient {
        return AppContext.get().client().virtualDesktopAdmin()
    }

    getCreatePermissionProfileForm(): VirtualDesktopPermissionProfileForm {
        return this.createPermissionProfileForm.current!
    }

    hideCreatePermissionProfileForm() {
        this.setState({
            showCreatePermissionProfileForm: false
        })
    }

    showCreatePermissionProfileForm() {
        this.setState({
            showCreatePermissionProfileForm: true
        }, () => {
            this.getCreatePermissionProfileForm().showModal()
        })
    }

    buildCreatePermissionProfileForm() {
        return (
            <VirtualDesktopPermissionProfileForm
                ref={this.createPermissionProfileForm}
                onDismiss={() => {
                    this.hideCreatePermissionProfileForm()
                }}
                onSubmit={(permissionProfile: VirtualDesktopPermissionProfile) => {
                    return this.getVirtualDesktopAdminClient().createPermissionProfile({
                            profile: permissionProfile
                        }
                    ).then(_ => {
                        this.setFlashMessage(
                            <p key={permissionProfile.profile_id}>Permission Profile: {permissionProfile.profile_id}, Create request submitted</p>, "success"
                        )
                        this.getListing().fetchRecords()
                        return Promise.resolve(true)
                    }).catch(error => {
                        this.getCreatePermissionProfileForm().setError(error.errorCode, error.message)
                        return Promise.resolve(false)
                    })
                }}
                editMode={false}
            />
        )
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

    // the names already open each profile; Edit sits in each row's menu instead of a select-then-act radio
    columnDefinitions: TableProps.ColumnDefinition<VirtualDesktopPermissionProfile>[] = [...VIRTUAL_DESKTOP_PERMISSION_PROFILE_TABLE_COLUMN_DEFINITIONS, {
        id: 'actions',
        header: <span className="ui-sr-only">Actions</span>,
        cardLabel: false,
        cell: e => <ButtonDropdown variant="icon" ariaLabel={`Actions for ${e.title || e.profile_id}`} items={[{id: 'edit', text: 'Edit'}]}
            onItemClick={() => this.setState({editing: e}, () => this.showEditPermissionProfileForm())}/>
    }]

    buildEditPermissionProfileForm() {
        return (
            <VirtualDesktopPermissionProfileForm
                ref={this.editPermissionProfileForm}
                profileToEdit={this.state.editing}
                onDismiss={() => {
                    this.hideEditPermissionProfileForm()
                }}
                onSubmit={(permissionProfile: VirtualDesktopPermissionProfile) => {
                    return this.getVirtualDesktopAdminClient().updatePermissionProfile({
                            profile: permissionProfile
                        }
                    ).then(_ => {
                        this.setFlashMessage(
                            <p key={permissionProfile.profile_id}>Permission Profile: {permissionProfile.profile_id}, Edit request submitted</p>, "success"
                        )
                        this.getListing().fetchRecords()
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

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Permission profiles"
                preferencesKey={'permission-profile'}
                showPreferences={true}
                description="What a person a desktop is shared with can do in it: view, type, copy, transfer files and more."
                primaryAction={{
                    id: 'create-permission-profile',
                    text: 'Create permission profile',
                    onClick: () => {
                        this.showCreatePermissionProfileForm()
                    }
                }}
                showPaginator={true}
                defaultSortingColumn="allows"
                defaultSortingDescending={false}
                onRecordsFetched={listing => this.setState({listed: listing})}
                onRefresh={() => this.getListing().fetchRecords()}
                onFetchRecords={() => {
                    return this.getVirtualDesktopUtilsClient().listPermissionProfiles({})
                }}
                columnDefinitions={this.columnDefinitions}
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
                        text: 'People and access',
                        href: '#/cluster/users'
                    },
                    {
                        text: 'Desktop permissions',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.state.showCreatePermissionProfileForm && this.buildCreatePermissionProfileForm()}
                        {this.state.showEditPermissionProfileForm && this.buildEditPermissionProfileForm()}
                        {this.state.listed && this.state.listed.length > 0 && <ListSummary label="Profiles" parts={[fullControl(this.state.listed)]}/>}
                        {this.buildListing()}
                    </div>
                }/>
        )
    }
}

export default withRouter(VirtualDesktopPermissionProfiles)
