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
import {GROUP_OR_PROJECT_NAME_PATTERN} from "../../common/form-patterns";
import React, {Component, RefObject} from "react";
import IdeaForm from "../../components/form";
import {AppContext} from "../../common";
import {User, Group} from "../../client/data-model";
import {choiceLabel} from "../cluster-admin/catalog-settings-section";
import IdeaListView from "../../components/list-view";
import IdeaSplitPanel from "../../components/split-panel";
import {USER_TABLE_COLUMN_DEFINITIONS} from "./users";
import {TaskFailureStatus} from "./group-cell";
import {moduleTitle} from "../cluster-admin/cluster-services";
import Utils from "../../common/utils";
import {listAllUsersInGroups} from "../../common/paging";
import IdeaConfirm from "../../components/modals";
import {AccountsClient} from "../../client";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {StatusIndicator, Box} from "../../ui";
import {withRouter} from "../../navigation/navigation-utils";

export interface GroupsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface GroupsState {
    splitPanelOpen: boolean
    groupSelected: boolean
    userInGroupSelected: boolean
    memberCount?: number
}

const CLUSTER_GROUPS: Record<string, string> = {'administrators-cluster-group': 'Cluster administrators', 'managers-cluster-group': 'Cluster managers'};
/** A readable title for the groups IDEA creates itself (their stored titles are generated, e.g. "Users for Module: scheduler, ModuleId: scheduler");
 * project and personal groups keep the title someone gave them. */
export function groupTitle(group: Pick<Group, 'name' | 'title'>): string {
    const name = group.name ?? ''
    const module = /^(.+)-(administrators|users)-module-group$/.exec(name)
    if (module) return `${moduleTitle(module[1])} ${module[2]}`
    return CLUSTER_GROUPS[name] ?? group.title ?? name
}

/** The list is read a page at a time, and this count sees the first page. */
export function memberCountLabel(count: number): string {
    return count >= 1000 ? `${count}+` : `${count}`
}

class Groups extends Component<GroupsProps, GroupsState> {

    createGroupForm: RefObject<IdeaForm | null>
    deleteGroupConfirmModal: RefObject<IdeaConfirm | null>
    removeUserFromGroupConfirmModal: RefObject<IdeaConfirm | null>
    listing: RefObject<IdeaListView | null>
    userListing: RefObject<IdeaListView | null>

    constructor(props: GroupsProps) {
        super(props);
        this.createGroupForm = React.createRef()
        this.deleteGroupConfirmModal = React.createRef()
        this.removeUserFromGroupConfirmModal = React.createRef()
        this.listing = React.createRef()
        this.userListing = React.createRef()
        this.state = {
            splitPanelOpen: false,
            groupSelected: false,
            userInGroupSelected: false
        }
    }

    authAdmin(): AccountsClient {
        return AppContext.get().client().accounts()
    }

    getCreateGroupForm(): IdeaForm {
        return this.createGroupForm.current!
    }

    getEnableDisableGroupConfirmModal(): IdeaConfirm {
        return this.deleteGroupConfirmModal.current!
    }

    getRemoveUserFromGroupConfirmModal(): IdeaConfirm {
        return this.removeUserFromGroupConfirmModal.current!
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getUserListing(): IdeaListView {
        return this.userListing.current!
    }

    isSelected(): boolean {
        return this.state.groupSelected
    }

    isSelectedGroupEnabled(): boolean {
        if (!this.isSelected()) {
            return false
        }
        return Utils.asBoolean(this.getSelected()?.enabled)
    }

    getSelected(): Group | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    isUserInGroupSelected(): boolean {
        return this.state.userInGroupSelected
    }

    buildCreateGroupForm() {
        return (
            <IdeaForm ref={this.createGroupForm}
                      name="add-user-group"
                      modal={true}
                      title="Create group"
                      primaryCtaTitle="Create group"
                      onSubmit={() => {
                          if (!this.getCreateGroupForm().validate()) {
                              return
                          }
                          const values = this.getCreateGroupForm().getValues()
                          return AppContext.get().client().accounts().createGroup({
                              group: {
                                  name: values.name.trim(),
                                  title: values.title.trim(),
                                  group_type: values.group_type.trim()
                              }
                          }).then(_ => {
                              this.getListing().fetchRecords()
                              this.getCreateGroupForm().reset().finally()
                              this.getCreateGroupForm().hideModal()
                          }).catch(error => {
                              this.getCreateGroupForm().setError(error.errorCode, error.message)
                          })
                      }}
                      onCancel={() => {
                          this.getCreateGroupForm().hideModal()
                      }}
                      params={[
                          {
                              name: 'title',
                              title: 'Title',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'name',
                              title: 'Group name',
                              data_type: 'str',
                              param_type: 'text',
                              help_text: 'Lowercase letters, digits and hyphens.',
                              validate: {
                                  required: true,
                                  regex: GROUP_OR_PROJECT_NAME_PATTERN,
                                  message: 'Use at least 3 lowercase letters, digits or hyphens.'
                              } as IdeaFormValidate
                          },
                          {
                              name: 'group_type',
                              title: 'Type',
                              data_type: 'str',
                              param_type: 'select',
                              help_text: 'New groups are project groups.',
                              choices: [
                                  {
                                      title: 'Project',
                                      value: 'project'
                                  }
                              ],
                              default: 'project',
                              validate: {
                                  required: true
                              }
                          }
                      ]}
            />
        )
    }

    buildEnableDisableGroupConfirmModal() {
        let message
        if (this.isSelectedGroupEnabled()) {
            message = 'Members lose the access this group gives them. Disable '
        } else {
            message = 'Members get back the access this group gives them. Enable '
        }
        return (
            <IdeaConfirm ref={this.deleteGroupConfirmModal}
                         title={(this.isSelectedGroupEnabled()) ? 'Disable group' : 'Enable group'}
                         onConfirm={() => {
                             const groupName = this.getSelected()!.name!
                             if (this.isSelectedGroupEnabled()) {
                                 this.authAdmin().disableGroup({
                                     group_name: groupName
                                 }).then(_ => {
                                     this.setState({
                                         groupSelected: false
                                     }, () => {
                                         this.props.onFlashbarChange({
                                             items: [
                                                 {
                                                     type: 'success',
                                                     content: `Disabled group ${groupName}.`,
                                                     dismissible: true
                                                 }
                                             ]
                                         })
                                         this.getListing().fetchRecords()
                                     })
                                 }).catch(error => {
                                     this.props.onFlashbarChange({
                                         items: [
                                             {
                                                 type: 'error',
                                                 content: `Could not disable group: ${error.message}`,
                                                 dismissible: true
                                             }
                                         ]
                                     })
                                 })
                             } else {
                                 this.authAdmin().enableGroup({
                                     group_name: groupName
                                 }).then(_ => {
                                     this.setState({
                                         groupSelected: false
                                     }, () => {
                                         this.props.onFlashbarChange({
                                             items: [
                                                 {
                                                     type: 'success',
                                                     content: `Enabled group ${groupName}.`,
                                                     dismissible: true
                                                 }
                                             ]
                                         })
                                         this.getListing().fetchRecords()
                                     })
                                 }).catch(error => {
                                     this.props.onFlashbarChange({
                                         items: [
                                             {
                                                 type: 'error',
                                                 content: `Could not enable group: ${error.message}`,
                                                 dismissible: true
                                             }
                                         ]
                                     })
                                 })
                             }
                         }}
            >
                {message}<Box variant="strong">{this.getSelected()?.name}</Box>?
            </IdeaConfirm>
        )
    }

    buildRemoveUserFromGroupConfirmModal() {
        return (
            <IdeaConfirm ref={this.removeUserFromGroupConfirmModal}
                         title="Remove from group"
                         onConfirm={() => {
                             const groupName = this.getSelected()!.name!
                             const usernames: string[] = []
                             this.getUserListing().getSelectedItems<User>().forEach(user => {
                                 usernames.push(user.username!)
                             })
                             this.authAdmin().removeUserFromGroup({
                                 group_name: groupName,
                                 usernames: usernames
                             }).then(_ => {
                                 this.setState({
                                     userInGroupSelected: false
                                 }, () => {
                                     this.getUserListing().fetchRecords()
                                 })
                             }).catch(error => {
                                 this.getUserListing().setFlashMessage(`Could not remove from group: ${error.message}`, 'error')
                             })
                         }}
            >
                These people leave <Box variant="strong">{this.getSelected()?.name}</Box> and lose the access it gives them:
                <ul>
                    {this.getUserListing()?.getSelectedItems<User>().map((user => {
                        return <li key={user.username}>{user.username}</li>
                    }))}
                </ul>
            </IdeaConfirm>
        )
    }

    buildListView() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Groups"
                preferencesKey={'groups'}
                filteringPlaceholder="Search by group name"
                showPreferences={false}
                description="Cluster user groups. Search matches group names."
                empty={<Box textAlign="center" color="inherit">No groups found. Search looks at group names, not titles.</Box>}
                enableExportToCsv={true}
                csvFilename={`idea_groups_export_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').split('Z')[0]}.csv`}
                primaryAction={{
                    id: 'create-group',
                    text: 'Create group',
                    onClick: () => {
                        this.getCreateGroupForm().showModal()
                    }
                }}
                // the one action needs a group to act on: it appears with the selection, as Actions does on Users
                secondaryActions={this.isSelected() ? [
                    {
                        id: 'enable-disable-group',
                        text: (this.isSelectedGroupEnabled()) ? 'Disable group' : 'Enable group',
                        onClick: () => {
                            this.getEnableDisableGroupConfirmModal().show()
                        }
                    }
                ] : []}
                showPaginator={true}
                showFilters={true}
                filters={[
                    {
                        key: 'group_name'
                    }
                ]}
                onFilter={(filters) => {
                    const groupNameToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(groupNameToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'group_name',
                                like: groupNameToken
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        groupSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                selectionType="single"
                onSelectionChange={_ => {
                    // the panel fetches for itself the first time it mounts
                    const panelMounted = this.userListing.current != null
                    this.setState({
                        groupSelected: true,
                        userInGroupSelected: false,
                        splitPanelOpen: true,
                        memberCount: undefined
                    }, () => {
                        if (panelMounted) {
                            this.getUserListing().fetchRecords()
                        }
                    })
                }}
                onRecordsFetched={() => {
                    // a fetch clears the row selection, so the actions and the panel must follow
                    this.setState({groupSelected: false, userInGroupSelected: false, splitPanelOpen: false})
                }}
                onFetchRecords={() => {
                    return AppContext.get().client().accounts().listGroups({
                        paginator: this.getListing().getPaginator(),
                        filters: this.getListing().getFilters(),
                        sort_by: this.getListing().getSortBy()
                    })
                }}
                columnDefinitions={[
                    {
                        id: 'title',
                        header: 'Group',
                        // the name sits under the title, so a mid-size screen keeps type and status in view
                        cell: e => <span className="ui-table__stack"><span>{groupTitle(e)}</span><span className="mono ui-table__stack-sub">{e.name}</span></span>,
                        sortingField: 'title'
                    },
                    {
                        id: 'name',
                        header: 'Group name',
                        // shown under the title; kept for the CSV export
                        hiddenByDefault: true,
                        cell: e => <span className="mono admin-id">{e.name}</span>,
                        sortingField: 'name'
                    },
                    {
                        id: 'group_type',
                        header: 'Type',
                        cell: e => e.group_type ? choiceLabel(e.group_type) : '—',
                        sortingField: 'group_type'
                    },
                    {
                        id: 'enabled',
                        header: 'Status',
                        cardLabel: false,
                        nowrap: true,
                        cell: e => e.last_task_failure ? <TaskFailureStatus failure={e.last_task_failure}/>
                            : e.enabled ? <StatusIndicator type="success">Enabled</StatusIndicator> : <StatusIndicator type="stopped">Disabled</StatusIndicator>,
                        sortingComparator: (a, b) => {
                            const valueA = a.enabled ? 1 : 0;
                            const valueB = b.enabled ? 1 : 0;
                            return valueA - valueB;
                        }
                    },
                    {
                        id: 'gid',
                        header: 'GID',
                        cell: e => <span className="mono">{e.gid ?? '—'}</span>,
                        sortingField: 'gid',
                        hideBelow: 760
                    }
                ]}
                // the server orders every group (a real cluster has hundreds), so a header sort is right across pages
                serverSort={{columns: {title: 'title', name: 'name', group_type: 'group_type', enabled: 'enabled', gid: 'gid'}, defaultColumn: 'title'}}
                cardColumns={['title', 'group_type', 'enabled']}
            />
        )
    }

    buildSplitPanelContent() {
        return (this.isSelected() &&
            <IdeaSplitPanel
                title={`Members of ${this.getSelected() ? groupTitle(this.getSelected()!) : ''}${this.state.memberCount == null ? '' : ` (${memberCountLabel(this.state.memberCount)})`}`}
            >
                <IdeaListView
                    ref={this.userListing}
                    // the panel title names the group and counts its members
                    title="Members"
                    hideTitle={true}
                    variant={'embedded'}
                    stickyHeader={false}
                    enableExportToCsv={true}
                    csvFilename={() => `users_in_${this.getSelected()?.name}_export_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').split('Z')[0]}.csv`}
                    // destructive, so not the copper primary; it appears once someone is picked
                    secondaryActions={this.isUserInGroupSelected() ? [{
                        id: 'remove-from-group',
                        text: 'Remove from group',
                        onClick: () => {
                            this.getRemoveUserFromGroupConfirmModal().show()
                        }
                    }] : []}
                    onFetchRecords={() => {
                        if (this.getSelected() == null) {
                            return Promise.resolve({})
                        }
                        return listAllUsersInGroups(request => AppContext.get().client().accounts().listUsersInGroup(request), [this.getSelected()!.name!])
                            .then(listing => ({listing}))
                    }}
                    selectionType="multi"
                    onSelectionChange={(event) => {
                        this.setState({
                            userInGroupSelected: event.detail.selectedItems.length > 0
                        })
                    }}
                    onRecordsFetched={(listing: any[]) => {
                        this.setState({memberCount: listing.length, userInGroupSelected: false})
                    }}
                    columnDefinitions={USER_TABLE_COLUMN_DEFINITIONS}
                    cardColumns={['username', 'email', 'enabled']}
                />
            </IdeaSplitPanel>)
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
                        text: 'Groups',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildCreateGroupForm()}
                        {this.buildEnableDisableGroupConfirmModal()}
                        {this.buildRemoveUserFromGroupConfirmModal()}
                        {this.buildListView()}
                    </div>
                }
                splitPanelOpen={this.state.splitPanelOpen}
                splitPanel={this.buildSplitPanelContent()}
                onSplitPanelToggle={(event: any) => {
                    this.setState({
                        splitPanelOpen: event.detail.open
                    })
                }}
            />
        )
    }
}

export default withRouter(Groups)
