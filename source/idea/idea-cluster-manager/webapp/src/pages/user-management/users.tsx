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
import React, {Component, RefObject, useRef, useState} from "react";
import {USERNAME_PATTERN, USERNAME_RULE} from "../../common/form-patterns";

import {AppContext} from "../../common";
import IdeaForm from "../../components/form";
import IdeaListView, {IdeaListViewColumn} from "../../components/list-view";
import {GetParamChoicesRequest, GetParamChoicesResult, SocaFilter, SocaUserInputChoice, User} from "../../client/data-model";
import {AccountsClient} from "../../client";
import Utils from "../../common/utils";
import IdeaConfirm from "../../components/modals";
import {Alert, StatusIndicator, Badge, Box, Button, FormField, Input, Modal, Multiselect, MultiselectProps, SpaceBetween} from "../../ui";
import {PasswordStrengthCheck} from "../../components/password-strength-check";
import {PASSWORD_MISMATCH} from "../auth/auth-interfaces";
import {GroupCell, groupsExport, ListDate, TaskFailureStatus} from "./group-cell";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {moduleTitle} from "../cluster-admin/cluster-services";

export interface UsersProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface UsersState {
    userSelected: boolean
    // these are added so that the dynamic options are not loaded as soon as the view is rendered.
    // dynamic options will be loaded only when the modal is displayed
    // the create user form does not have any dynamic options and hence not required.
    showAddUserToGroupForm: boolean
    showRemoveUserFromGroupForm: boolean
    showSetPasswordModal: boolean
    setPasswordUsername: string
    showInstanceTypeExceptionsModal: boolean
    instanceTypeExceptionOptions: ReadonlyArray<MultiselectProps.Option>
    selectedInstanceTypeExceptions: ReadonlyArray<MultiselectProps.Option>
    loadingInstanceTypeExceptions: boolean
    savingInstanceTypeExceptions: boolean
}

interface SetPasswordDialogProps {
    username: string;
    onClose: () => void;
    onSaved: (username: string) => void;
}

/**
 * Sets a new password for a user in the IDEA token state while single sign-on is off.
 * Shows password rules immediately before the administrator starts typing.
 */
function SetPasswordDialog({username, onClose, onSaved}: SetPasswordDialogProps): React.JSX.Element {
    const [nextPassword, setNextPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [strong, setStrong] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const rulesRef = useRef<PasswordStrengthCheck>(null);
    const mismatch = confirmPassword !== "" && confirmPassword !== nextPassword;
    const ready = strong && nextPassword === confirmPassword && !busy;

    const dismiss = () => {
        if (busy) {
            return;
        }
        onClose();
    };

    const submit = async () => {
        if (!ready) {
            return;
        }
        setBusy(true);
        setError("");
        try {
            await AppContext.get().client().accounts().resetPassword({
                username,
                password: nextPassword
            });
            onSaved(username);
        } catch (failure: unknown) {
            const message = failure instanceof Error
                ? failure.message
                : (typeof failure === "object" && failure !== null && "message" in failure && typeof failure.message === "string")
                    ? failure.message
                    : "Could not set password. Try again.";
            setError(message);
            setBusy(false);
        }
    };

    const onKeyDown = (event: {detail: {key: string}}) => {
        if (event.detail.key === "Enter") {
            void submit();
        }
    };

    return (
        <Modal
            visible={true}
            header="Set password"
            closeAriaLabel="Close"
            onDismiss={dismiss}
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button disabled={busy} onClick={dismiss}>Cancel</Button>
                        <Button
                            variant="primary"
                            loading={busy}
                            loadingText="Setting password"
                            disabled={!ready}
                            onClick={() => void submit()}
                        >
                            Set password
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <Box variant="p">
                    Set a new password for <Box variant="strong" display="inline">{username}</Box>. This signs them out and revokes their API tokens.
                </Box>
                {error && <Alert type="error">{error}</Alert>}
                <FormField label="New password">
                    <Input
                        type="password"
                        value={nextPassword}
                        autoComplete={false}
                        autoFocus
                        disabled={busy}
                        onKeyDown={onKeyDown}
                        onChange={(event) => {
                            const value = event.detail.value;
                            setNextPassword(value);
                            setStrong(rulesRef.current?.checkPassword(value) ?? false);
                        }}
                    />
                </FormField>
                <PasswordStrengthCheck ref={rulesRef} title="The password needs"/>
                <FormField label="Confirm new password" errorText={mismatch ? PASSWORD_MISMATCH : undefined}>
                    <Input
                        type="password"
                        value={confirmPassword}
                        autoComplete={false}
                        disabled={busy}
                        onKeyDown={onKeyDown}
                        onChange={(event) => setConfirmPassword(event.detail.value)}
                    />
                </FormField>
            </SpaceBetween>
        </Modal>
    );
}

export const USER_TABLE_COLUMN_DEFINITIONS: IdeaListViewColumn<User>[] = [
    {
        id: 'username',
        header: 'Username',
        // an administrator is the exception, so it is a tag on the name, not a Yes/No column of mostly No
        cell: e => e.sudo ? <span className="admin-inline">{e.username}<Badge>Admin</Badge></span> : e.username,
        sortingField: 'username'
    },
    {
        id: 'uid',
        header: 'UID',
        cell: e => <span className="mono">{e.uid}</span>,
        sortingField: 'uid',
        // ids step aside first on a mid-size screen, so status, groups and dates stay in view
        hideBelow: 900
    },
    {
        id: 'gid',
        header: 'GID',
        cell: e => <span className="mono">{e.gid}</span>,
        sortingField: 'gid',
        hideBelow: 900
    },
    {
        id: 'email',
        header: 'Email',
        cell: e => e.email,
        sortingField: 'email'
    },
    {
        id: 'sudo',
        header: 'Admin',
        // shown as the tag on the username; kept for the CSV export
        hiddenByDefault: true,
        cell: e => (e.sudo) ? 'Yes' : 'No',
        sortingComparator: (a, b) => {
            const valueA = a.sudo ? 1 : 0;
            const valueB = b.sudo ? 1 : 0;
            return valueA - valueB;
        }
    },
    {
        id: 'enabled',
        header: 'Status',
        width: 140,
        cardLabel: false,
        cell: e => e.last_task_failure ? <TaskFailureStatus failure={e.last_task_failure}/>
            : e.enabled ? <StatusIndicator type="success">Enabled</StatusIndicator> : <StatusIndicator type="stopped">Disabled</StatusIndicator>,
        sortingComparator: (a, b) => {
            const valueA = a.enabled ? 1 : 0;
            const valueB = b.enabled ? 1 : 0;
            return valueA - valueB;
        }
    },
    {
        id: 'groups',
        header: 'Groups',
        // the list sorts by Created, so the group count is what steps aside on a mid-size screen
        hideBelow: 800,
        cell: user => <GroupCell groups={user.additional_groups}/>,
        exportValue: user => groupsExport(user.additional_groups),
        sortingComparator: (a, b) => {
            const aGroups = a.additional_groups || [];
            const bGroups = b.additional_groups || [];
            return aGroups.length - bGroups.length;
        }
    },
    {
        id: 'created_on',
        header: 'Created',
        nowrap: true,
        cell: e => <ListDate value={e.created_on}/>,
        sortingComparator: (a, b) => {
            const dateA = a.created_on ? new Date(a.created_on).getTime() : 0;
            const dateB = b.created_on ? new Date(b.created_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

class Users extends Component<UsersProps, UsersState> {

    createUserForm: RefObject<IdeaForm | null>
    addUserToGroupForm: RefObject<IdeaForm | null>
    removeUserFromGroupForm: RefObject<IdeaForm | null>
    toggleAdminUserConfirmModal: RefObject<IdeaConfirm | null>
    toggleUserEnabledConfirmModal: RefObject<IdeaConfirm | null>
    resetPasswordConfirmModal: RefObject<IdeaConfirm | null>
    listing: RefObject<IdeaListView | null>

    constructor(props: UsersProps) {
        super(props);
        this.createUserForm = React.createRef()
        this.addUserToGroupForm = React.createRef()
        this.removeUserFromGroupForm = React.createRef()
        this.toggleAdminUserConfirmModal = React.createRef()
        this.toggleUserEnabledConfirmModal = React.createRef()
        this.resetPasswordConfirmModal = React.createRef()
        this.listing = React.createRef()
        this.state = {
            userSelected: false,
            showAddUserToGroupForm: false,
            showRemoveUserFromGroupForm: false,
            showSetPasswordModal: false,
            setPasswordUsername: "",
            showInstanceTypeExceptionsModal: false,
            instanceTypeExceptionOptions: [],
            selectedInstanceTypeExceptions: [],
            loadingInstanceTypeExceptions: false,
            savingInstanceTypeExceptions: false
        }
    }

    authAdmin(): AccountsClient {
        return AppContext.get().client().accounts()
    }

    getCreateUserForm(): IdeaForm {
        return this.createUserForm.current!
    }

    getAddUserToGroupForm(): IdeaForm {
        return this.addUserToGroupForm.current!
    }

    getRemoveUserFromGroupForm(): IdeaForm {
        return this.removeUserFromGroupForm.current!
    }

    getToggleAdminUserConfirmModal(): IdeaConfirm {
        return this.toggleAdminUserConfirmModal.current!
    }

    getToggleUserEnabledConfirmModal(): IdeaConfirm {
        return this.toggleUserEnabledConfirmModal.current!
    }

    getResetPasswordConfirmModal(): IdeaConfirm {
        return this.resetPasswordConfirmModal.current!
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }


    buildCreateUserForm() {

        const getPermissionChoices = () => {
            const module = (moduleId: string, name: string) => [
                {title: `${moduleTitle(name)} administrator`, description: `Administers the ${moduleId} module`, value: `module:administrators:${moduleId}`},
                {title: `${moduleTitle(name)} user`, description: `Uses the ${moduleId} module`, value: `module:users:${moduleId}`},
            ]
            const clusterSettingsService = AppContext.get().getClusterSettingsService()
            return [
                {title: 'Administrator', description: 'Every module, with root on the shared file systems', value: 'cluster:administrators'},
                {title: 'Manager', description: 'Every module, without root on the file systems', value: 'cluster:managers'},
                ...module('cluster-manager', 'cluster-manager'),
                ...(clusterSettingsService.isSchedulerDeployed() ? module('scheduler', 'scheduler') : []),
                ...(clusterSettingsService.isVirtualDesktopDeployed() ? module('vdc', 'virtual-desktop-controller') : []),
            ]
        }

        return (
            <IdeaForm ref={this.createUserForm}
                      name="create-user"
                      modal={true}
                      title="Create user"
                      primaryCtaTitle="Create user"
                      onSubmit={() => {
                          if (!this.getCreateUserForm().validate()) {
                              return
                          }
                          const values = this.getCreateUserForm().getValues()

                          let sudo = false
                          const additional_groups: string[] = []
                          values.permissions.forEach((permission: string) => {
                              switch (permission) {
                                  case 'cluster:administrators':
                                      sudo = true
                                      break
                                  case 'cluster:managers':
                                      additional_groups.push('managers-cluster-group')
                                      break
                                  default:
                                      const tokens = permission.split(':')
                                      if (tokens.length === 3 && tokens[0] === 'module') {
                                          const moduleId = tokens[2]
                                          const moduleAdmin = tokens[1] === 'administrators'
                                          if (moduleAdmin) {
                                              additional_groups.push(`${moduleId}-administrators-module-group`)
                                          } else {
                                              additional_groups.push(`${moduleId}-users-module-group`)
                                          }
                                      }
                              }
                          })

                          return this.authAdmin().createUser({
                              user: {
                                  username: values.username,
                                  email: values.email,
                                  sudo: sudo,
                                  password: values.password,
                                  login_shell: values.login_shell,
                                  additional_groups: additional_groups
                              },
                              email_verified: values.email_verified
                          }).then(_ => {
                              this.props.onFlashbarChange({
                                  items: [
                                      {
                                          type: 'success',
                                          content: `Created user ${values.username}.`,
                                          dismissible: true
                                      }
                                  ]
                              })
                              this.getListing().fetchRecords()
                              this.getCreateUserForm().hideModal()
                          }).catch(error => {
                              this.getCreateUserForm().setError(error.errorCode, error.message)
                          })
                      }}
                      onCancel={() => {
                          this.getCreateUserForm().hideModal()
                      }}
                      params={[
                          {
                              name: 'username',
                              title: 'Username',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true,
                                  regex: USERNAME_PATTERN,
                                  message: USERNAME_RULE
                              } as IdeaFormValidate
                          },
                          {
                              name: 'email',
                              title: 'Email',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'email_verified',
                              title: 'Email verified',
                              description: 'Off: IDEA emails a verification code to this address.',
                              data_type: 'bool',
                              param_type: 'text',
                              validate: {
                                  required: true
                              },
                              default: false
                          },
                          {
                              name: 'password',
                              title: 'Password',
                              description: 'Needed because the email is already verified.',
                              data_type: 'str',
                              param_type: 'new-password',
                              validate: {
                                  required: true
                              },
                              when: {
                                  param: 'email_verified',
                                  eq: true
                              }
                          },
                          {
                              name: 'permissions',
                              title: 'Permissions',
                              data_type: 'str',
                              param_type: 'select',
                              multiple: true,
                              choices: getPermissionChoices(),
                              validate: {
                                  required: true,
                                  message: 'Choose at least one permission.'
                              } as IdeaFormValidate
                          },
                          {
                              name: 'login_shell',
                              title: 'Login shell',
                              data_type: 'str',
                              param_type: 'select',
                              choices: [
                                  {
                                      title: 'Bash (/bin/bash)',
                                      value: '/bin/bash'
                                  },
                                  {
                                      title: 'Shell (/bin/sh)',
                                      value: '/bin/sh'
                                  },
                                  {
                                      title: 'Bash (/usr/bin/bash)',
                                      value: '/usr/bin/bash'
                                  },
                                  {
                                      title: 'Shell (/usr/bin/sh)',
                                      value: '/usr/bin/sh'
                                  },
                                  {
                                      title: 'tcsh (/bin/tcsh)',
                                      value: '/bin/tcsh'
                                  },
                                  {
                                      title: 'csh (/bin/csh)',
                                      value: '/bin/csh'
                                  }
                              ],
                              default: '/bin/bash'
                          }
                      ]}/>
        )
    }

    /**
     * list groups as choices
     * used by AddUserToGroup and RemoveUserFromGroup Forms.
     * @param filters
     * @private
     */
    private listGroupsAsChoices(filters: SocaFilter[]) {
        return this.authAdmin().listGroups({
            filters: filters
        }).then(result => {
            const listing = result.listing!
            if (listing.length === 0) {
                return {
                    listing: []
                }
            } else {
                const choices: any = []
                listing.forEach((value) => {
                    choices.push({
                        title: `${value.name} (${value.gid})`,
                        value: value.name
                    })
                })
                return {
                    listing: choices
                }
            }
        })
    }

    buildAddUserToGroupForm() {
        return <IdeaForm ref={this.addUserToGroupForm}
                         name="add-user-to-group"
                         title="Add to group"
                         primaryCtaTitle="Add to group"
                         modal={true}
                         onCancel={() => {
                             this.hideAddUserToGroupForm()
                         }}
                         onSubmit={() => {
                             if (!this.getAddUserToGroupForm().validate()) {
                                 return
                             }
                             const values = this.getAddUserToGroupForm().getValues()
                             const username = this.getSelectedUser()?.username!
                             return this.authAdmin().addUserToGroup({
                                 usernames: [username],
                                 group_name: values.group_name
                             }).then(_ => {
                                 this.props.onFlashbarChange({
                                     items: [
                                         {
                                             type: 'success',
                                             content: `Added ${username} to ${values.group_name}.`,
                                             dismissible: true
                                         }
                                     ]
                                 })
                                 this.hideAddUserToGroupForm()
                                 this.getListing().fetchRecords()
                             }).catch(error => {
                                 this.getAddUserToGroupForm().setError(error.errorCode, error.message)
                             })
                         }}
                         onFetchOptions={(request: GetParamChoicesRequest): Promise<GetParamChoicesResult> => {
                             if (request.param === 'group_name') {
                                 let filters = []
                                 if (request.filters && request.filters.length > 0) {
                                     const filterValue = Utils.asString(request.filters[0].value).trim().toLowerCase()
                                     if (Utils.isNotEmpty(filterValue)) {
                                         filters.push({
                                             key: 'group_name',
                                             like: filterValue
                                         })
                                     }
                                 }
                                 return this.listGroupsAsChoices(filters)
                             } else {
                                 return Promise.resolve({
                                     listing: []
                                 })
                             }
                         }}
                         params={[
                             {
                                 name: 'group_name',
                                 title: 'Group',
                                 description: 'The group to add this person to.',
                                 data_type: 'str',
                                 param_type: 'autocomplete',
                                 validate: {
                                     required: true
                                 }
                             }
                         ]}/>
    }

    showAddUserToGroupForm() {
        this.setState({
            showAddUserToGroupForm: true
        }, () => {
            this.getAddUserToGroupForm().showModal()
        })
    }

    hideAddUserToGroupForm() {
        this.setState({
            showAddUserToGroupForm: false
        })
    }

    buildRemoveUserFromGroupForm() {
        return <IdeaForm ref={this.removeUserFromGroupForm}
                         name="remove-user-from-group"
                         title="Remove from group"
                         primaryCtaTitle="Remove from group"
                         modal={true}
                         onCancel={() => {
                             this.hideRemoveUserFromGroupForm()
                         }}
                         onSubmit={() => {
                             if (!this.getRemoveUserFromGroupForm().validate()) {
                                 return
                             }
                             const values = this.getRemoveUserFromGroupForm().getValues()
                             const username = this.getSelectedUser()?.username!
                             return this.authAdmin().removeUserFromGroup({
                                 usernames: [username],
                                 group_name: values.group_name
                             }).then(_ => {
                                 this.props.onFlashbarChange({
                                     items: [
                                         {
                                             type: 'success',
                                             content: `Removed ${username} from ${values.group_name}.`,
                                             dismissible: true
                                         }
                                     ]
                                 })
                                 this.hideRemoveUserFromGroupForm()
                                 this.getListing().fetchRecords()
                             }).catch(error => {
                                 this.getRemoveUserFromGroupForm().setError(error.errorCode, error.message)
                             })
                         }}
                         onFetchOptions={(request: GetParamChoicesRequest): Promise<GetParamChoicesResult> => {
                             if (request.param === 'group_name') {
                                 const groups = this.getSelectedUser()?.additional_groups
                                 const listing: SocaUserInputChoice[] = []
                                 groups?.forEach(group => {
                                     listing.push({
                                         title: group,
                                         value: group
                                     })
                                 })
                                 return Promise.resolve({
                                     listing: listing
                                 })
                             } else {
                                 return Promise.resolve({
                                     listing: []
                                 })
                             }
                         }}
                         params={[
                             {
                                 name: 'group_name',
                                 title: 'Group',
                                 description: 'The group to remove this person from.',
                                 data_type: 'str',
                                 param_type: 'autocomplete',
                                 validate: {
                                     required: true
                                 }
                             }
                         ]}/>
    }

    showRemoveUserFromGroupForm() {
        this.setState({
            showRemoveUserFromGroupForm: true
        }, () => {
            this.getRemoveUserFromGroupForm().showModal()
        })
    }

    hideRemoveUserFromGroupForm() {
        this.setState({
            showRemoveUserFromGroupForm: false
        })
    }

    buildToggleAdminUserConfirmModal() {
        let message
        if (this.isSelectedUserAdmin()) {
            message = 'They lose root on the shared file systems and admin pages. Remove admin rights from '
        } else {
            message = 'They get root on the shared file systems and every admin page. Make an admin of '
        }
        return (
            <IdeaConfirm ref={this.toggleAdminUserConfirmModal}
                         title={(this.isSelectedUserAdmin()) ? 'Remove admin rights' : 'Make admin'}
                         confirmLabel={this.isSelectedUserAdmin() ? 'Remove admin rights' : 'Make admin'}
                         onConfirm={() => {
                             const username = this.getSelectedUser()?.username
                             if (this.isSelectedUserAdmin()) {
                                 this.authAdmin().removeSudoUser({
                                     username: username
                                 }).then(_ => {
                                     this.getListing().fetchRecords()
                                     this.setFlashMessage(`${username} is no longer an admin.`, 'success')
                                 }).catch(error => {
                                     this.setFlashMessage(`Could not revoke admin rights: ${error.message}`, 'error')
                                 })
                             } else {
                                 this.authAdmin().addSudoUser({
                                     username: username
                                 }).then(_ => {
                                     this.getListing().fetchRecords()
                                     this.setFlashMessage(`${username} is now an admin.`, 'success')
                                 }).catch(error => {
                                     this.setFlashMessage(`Could not grant admin rights: ${error.message}`, 'error')
                                 })
                             }
                         }}>
                {message}<Box variant="strong">{this.getSelectedUser()?.username}</Box>?
            </IdeaConfirm>
        )
    }

    buildToggleUserEnabledConfirmModal() {
        let message
        if (this.isSelectedUserEnabled()) {
            message = 'They can no longer sign in. Disable '
        } else {
            message = 'They can sign in again. Enable '
        }
        return (
            <IdeaConfirm ref={this.toggleUserEnabledConfirmModal}
                         title={(this.isSelectedUserEnabled()) ? 'Disable user' : 'Enable user'}
                         onConfirm={() => {
                             const username = this.getSelectedUser()?.username
                             if (this.isSelectedUserEnabled()) {
                                 this.authAdmin().disableUser({
                                     username: username
                                 }).then(_ => {
                                     this.getListing().fetchRecords()
                                     this.setFlashMessage(`Disabled ${username}.`, 'success')
                                 }).catch(error => {
                                     this.setFlashMessage(`Could not disable user: ${error.message}`, 'error')
                                 })
                             } else {
                                 this.authAdmin().enableUser({
                                     username: username
                                 }).then(_ => {
                                     this.getListing().fetchRecords()
                                     this.setFlashMessage(`Enabled ${username}.`, 'success')
                                 }).catch(error => {
                                     this.setFlashMessage(`Could not enable user: ${error.message}`, 'error')
                                 })
                             }
                         }}>
                {message}<Box variant="strong">{this.getSelectedUser()?.username}</Box>?
            </IdeaConfirm>
        )
    }

    buildResetPasswordConfirmModal() {
        return (
            <IdeaConfirm ref={this.resetPasswordConfirmModal}
                         title="Reset password"
                         onConfirm={() => {
                             const username = this.getSelectedUser()!.username!
                             this.authAdmin().resetPassword({
                                 username: username
                             }).then(_ => {
                                 this.getListing().fetchRecords()
                                 this.setFlashMessage(`Reset email sent to ${username}. Their API tokens were revoked.`, 'success')
                             }).catch(error => {
                                 this.setFlashMessage(`Could not reset password for user: ${error.message}`, 'error')
                             })
                         }}
            >
                This emails <Box variant="strong" display="inline">{this.getSelectedUser()?.username}</Box> a password reset and revokes their API tokens.
            </IdeaConfirm>
        )
    }

    showInstanceTypeExceptionsModal() {
        const selected = (this.getSelectedUser()?.instance_type_exceptions || []).map(instanceType => ({
            label: instanceType,
            value: instanceType
        }))
        this.setState({
            showInstanceTypeExceptionsModal: true,
            selectedInstanceTypeExceptions: selected,
            loadingInstanceTypeExceptions: true
        })
        AppContext.get().getClusterSettingsService().getInstanceTypes().then(instanceTypes => {
            const options = instanceTypes
                .map(instanceType => instanceType.InstanceType)
                .filter(instanceType => Utils.isNotEmpty(instanceType))
                .sort()
                .map(instanceType => ({label: instanceType, value: instanceType}))
            this.setState({
                instanceTypeExceptionOptions: options,
                loadingInstanceTypeExceptions: false
            })
        }).catch(error => {
            this.setState({loadingInstanceTypeExceptions: false})
            this.setFlashMessage(`Could not load instance types: ${error.message}`, 'error')
        })
    }

    saveInstanceTypeExceptions() {
        const username = this.getSelectedUser()!.username!
        const instanceTypeExceptions = this.state.selectedInstanceTypeExceptions
            .map(option => option.value)
            .filter((value): value is string => value !== undefined)
        this.setState({savingInstanceTypeExceptions: true})
        this.authAdmin().modifyUser({
            user: {
                username: username,
                instance_type_exceptions: instanceTypeExceptions
            }
        }).then(_ => {
            this.setState({
                showInstanceTypeExceptionsModal: false,
                savingInstanceTypeExceptions: false
            })
            this.getListing().fetchRecords()
            this.setFlashMessage(`Instance type exceptions for ${username} were saved.`, 'success')
        }).catch(error => {
            this.setState({savingInstanceTypeExceptions: false})
            this.setFlashMessage(`Could not save instance type exceptions: ${error.message}`, 'error')
        })
    }

    buildInstanceTypeExceptionsModal() {
        return <Modal
            visible={this.state.showInstanceTypeExceptionsModal}
            header="Virtual desktop instance type exceptions"
            closeAriaLabel="Close"
            onDismiss={() => this.setState({showInstanceTypeExceptionsModal: false})}
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button onClick={() => this.setState({showInstanceTypeExceptionsModal: false})}>Cancel</Button>
                        <Button
                            variant="primary"
                            loading={this.state.savingInstanceTypeExceptions}
                            onClick={() => this.saveInstanceTypeExceptions()}>Save</Button>
                    </SpaceBetween>
                </Box>
            }>
            <FormField
                label="Instance types"
                description="These instance types are available to this user in addition to the global allow list.">
                <Multiselect
                    selectedOptions={this.state.selectedInstanceTypeExceptions}
                    options={this.state.instanceTypeExceptionOptions}
                    statusType={this.state.loadingInstanceTypeExceptions ? 'loading' : 'finished'}
                    loadingText="Loading instance types"
                    placeholder="Choose instance types"
                    onChange={({detail}) => this.setState({selectedInstanceTypeExceptions: detail.selectedOptions})}
                />
            </FormField>
        </Modal>
    }

    setFlashMessage(message: string, type: 'success' | 'info' | 'error') {
        this.props.onFlashbarChange({
            items: [
                {
                    content: message,
                    type: type,
                    dismissible: true
                }
            ]
        })
    }

    isSelected(): boolean {
        return this.state.userSelected
    }

    getSelectedUser(): User | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem<User>()
    }

    isSelectedUserAdmin(): boolean {
        if (!this.isSelected()) {
            return false
        }
        const selectedUser = this.getSelectedUser()
        if (selectedUser == null) {
            return false
        }
        return Utils.asBoolean(selectedUser.sudo, false)
    }

    isSelectedUserEnabled(): boolean {
        if (!this.isSelected()) {
            return false
        }
        const selectedUser = this.getSelectedUser()
        if (selectedUser == null) {
            return false
        }
        return selectedUser.enabled!
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                preferencesKey={'users'}
                filteringPlaceholder="Search by username"
                showPreferences={false}
                title="Users"
                description="Cluster users. Search matches usernames."
                empty={<Box textAlign="center" color="inherit">No users found. Search looks at usernames only.</Box>}
                selectionType="single"
                enableExportToCsv={true}
                csvFilename={`idea_users_export_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').split('Z')[0]}.csv`}
                primaryAction={{
                    id: 'create-user',
                    text: 'Create user',
                    onClick: () => {
                        this.getCreateUserForm().showModal()
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                secondaryActions={[
                    {
                        id: 'add-user-to-group',
                        text: 'Add user to group',
                        onClick: () => {
                            this.showAddUserToGroupForm()
                        }
                    },
                    {
                        id: 'remove-user-from-group',
                        text: 'Remove user from group',
                        onClick: () => {
                            this.showRemoveUserFromGroupForm()
                        }
                    },
                    {
                        id: 'toggle-sudo-user',
                        text: (this.isSelectedUserAdmin()) ? 'Remove admin rights' : 'Make admin',
                        onClick: () => {
                            this.getToggleAdminUserConfirmModal().show()
                        }
                    },
                    ...(Utils.isForgotPasswordEnabled()
                        ? [{
                            id: 'reset-password',
                            text: 'Reset password',
                            onClick: () => {
                                this.getResetPasswordConfirmModal().show()
                            }
                        }]
                        : (!Utils.isSsoEnabled()
                            ? [{
                                id: 'reset-password',
                                text: 'Set password',
                                onClick: () => {
                                    const username = this.getSelectedUser()?.username ?? "";
                                    if (username.length > 0) {
                                        this.setState({showSetPasswordModal: true, setPasswordUsername: username});
                                    }
                                }
                            }]
                            : [])),
                    {
                        id: 'set-instance-type-exceptions',
                        text: 'Set virtual desktop instance types',
                        onClick: () => {
                            this.showInstanceTypeExceptionsModal()
                        }
                    },
                    // the consequential one goes last
                    {
                        id: 'toggle-user-enabled',
                        text: (this.isSelectedUserEnabled()) ? 'Disable user' : 'Enable user',
                        onClick: () => {
                            this.getToggleUserEnabledConfirmModal().show()
                        }
                    }
                ]}
                showPaginator={true}
                showFilters={true}
                defaultSortingColumn="created_on"
                defaultSortingDescending={true}
                filters={[
                    {
                        key: 'username'
                    }
                ]}
                onFilter={(filters) => {
                    const usernameToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(usernameToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'username',
                                like: usernameToken
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        userSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        userSelected: true
                    })
                }}
                onRecordsFetched={() => {
                    // a fetch clears the row selection, so the actions must follow
                    this.setState({userSelected: false})
                }}
                onFetchRecords={() => {
                    return this.authAdmin().listUsers({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator()
                    })
                }}
                columnDefinitions={USER_TABLE_COLUMN_DEFINITIONS}
                cardColumns={['username', 'email', 'enabled']}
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
                        text: 'Cluster management',
                        href: '#/cluster/status'
                    },
                    {
                        text: 'Users',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildCreateUserForm()}
                        {this.state.showAddUserToGroupForm && this.buildAddUserToGroupForm()}
                        {this.state.showRemoveUserFromGroupForm && this.buildRemoveUserFromGroupForm()}
                        {this.buildToggleAdminUserConfirmModal()}
                        {this.buildToggleUserEnabledConfirmModal()}
                        {Utils.isForgotPasswordEnabled() && this.buildResetPasswordConfirmModal()}
                        {this.state.showSetPasswordModal && (
                            <SetPasswordDialog
                                username={this.state.setPasswordUsername}
                                onClose={() => this.setState({showSetPasswordModal: false, setPasswordUsername: ""})}
                                onSaved={(username) => {
                                    this.setState({showSetPasswordModal: false, setPasswordUsername: ""});
                                    this.getListing().fetchRecords();
                                    this.setFlashMessage(`Password set for ${username}. Their sessions and API tokens were revoked.`, "success");
                                }}
                            />
                        )}
                        {this.buildInstanceTypeExceptionsModal()}
                        {this.buildListing()}
                    </div>
                }
            />
        )
    }

}

export default withRouter(Users)
