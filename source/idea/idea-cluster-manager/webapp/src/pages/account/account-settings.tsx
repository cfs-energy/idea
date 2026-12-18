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

import ApiTokens from './api-tokens'
import ChangePasswordDialog from './change-password'
import React, {Component, RefObject} from "react";

import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {Alert, Box, Button, ButtonDropdown, Container, FormField, Header, Select, SpaceBetween, StatusIndicator, Table, Tabs, Toggle} from "../../ui";
import {applyTheme} from "../../common/theme";
import type {TableProps} from "../../ui";
import {ProjectBedrockModels} from "../../components/common";
import {AuthClient, ProjectsClient} from "../../client";
import {AppContext} from "../../common";
import {AuthService} from "../../service";
import {User, ListUsersInGroupResult, Project} from "../../client/data-model";
import IdeaForm from "../../components/form";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import Utils from "../../common/utils";
import * as dot from "../../common/dot";
import {Constants} from "../../common/constants";
import {formatDateTime} from "../../common/dates";
import "./account-settings.css";

export interface AccountSettingsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface AccountSettingsState {
    changingPassword?: boolean
    darkMode?: boolean
    compactMode?: boolean
    user: User | null
    userError: boolean
    usersInGroup: User[] | null
    usersInGroupError: boolean
    projects: Project[] | null
    projectsError: string | null
    bedrockEnabled: boolean
    savingLandingPage: boolean
}

const MY_PROJECTS_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<Project>[] = [
    {
        id: 'title',
        header: 'Title',
        cell: project => project.title
    },
    {
        id: 'name',
        header: 'Project code',
        cell: project => <span className="mono">{project.name}</span>
    },
    {
        id: 'description',
        header: 'Description',
        cell: project => project.description || '-'
    },
    {
        id: 'enabled',
        header: 'Status',
        cell: project => (project.enabled) ? <StatusIndicator type="success">Enabled</StatusIndicator> :
            <StatusIndicator type="stopped">Disabled</StatusIndicator>
    },
    {
        id: 'ldap-groups',
        header: 'Groups',
        cell: project => (project.ldap_groups && project.ldap_groups.length > 0) ? project.ldap_groups.join(', ') : '-'
    }
]

const LANDING_OPTIONS = [
    {label: 'Cluster default', value: ''},
    {label: 'Home', value: 'home'},
    {label: 'My jobs', value: 'my-jobs'},
    {label: 'My desktops', value: 'my-desktops'},
    {label: 'Files', value: 'files'},
    {label: 'My costs', value: 'my-costs'},
    {label: 'Dashboards', value: 'reports'}
]

const landingOptions = () => LANDING_OPTIONS.filter(option => option.value !== 'reports' || AppContext.get().getClusterSettingsService().isCustomDashboardEnabled());

// shown only when bedrock.enabled. Renders the project model list with the same
// component as the script workbench.
const MY_PROJECTS_BEDROCK_COLUMN_DEFINITION: TableProps.ColumnDefinition<Project> = {
    id: 'bedrock-models',
    header: 'AI models',
    minWidth: 260,
    cell: project => <ProjectBedrockModels project={project}/>
}

/** label, value, and whether the value is long (an email, a path, a list), so it takes a whole row on a phone */
type Field = [string, React.ReactNode, boolean?]

/** Label over value, in a grid: short values pair up two to a row on a phone, long ones take the row. */
const Fields = ({items}: {items: Field[]}) => <dl className="acct-fields">
    {items.map(([label, value, wide]) => <div key={label} className={wide ? 'ui-kv__pair acct-fields__wide' : 'ui-kv__pair'}>
        <dt className="ui-kv__label">{label}</dt>
        <dd className="ui-kv__value">{value}</dd>
    </div>)}
</dl>

const createdOn = (value?: string | number) => {
    const date = value == null ? null : new Date(value)
    return date && !Number.isNaN(date.getTime()) ? formatDateTime(date) : '—'
}

class AccountSettings extends Component<AccountSettingsProps, AccountSettingsState> {

    addUserToGroupForm: RefObject<IdeaForm | null>
    removeUserFromGroupForm: RefObject<IdeaForm | null>

    constructor(props: AccountSettingsProps) {
        super(props);
        this.addUserToGroupForm = React.createRef()
        this.removeUserFromGroupForm = React.createRef()
        this.state = {
            user: null,
            userError: false,
            usersInGroup: null,
            usersInGroupError: false,
            projects: null,
            projectsError: null,
            bedrockEnabled: false,
            savingLandingPage: false
        }
    }

    componentDidMount() {
        this.loadProfile()
        this.fetchProjects().finally()
        AppContext.get().getClusterSettingsService().getModuleSettings(Constants.MODULE_CLUSTER_MANAGER).then(settings => {
            this.setState({
                bedrockEnabled: Utils.asBoolean(dot.pick('bedrock.enabled', settings), false)
            })
        }).catch(error => {
            console.error(error)
        })
    }

    loadProfile() {
        this.setState({userError: false})
        this.fetchUser().then(() => {
            this.fetchUsersInGroup().finally()
        }).catch(() => {
            this.setState({userError: true})
        })
    }

    getAuthService(): AuthService {
        return AppContext.get().auth()
    }

    getAuthClient(): AuthClient {
        return AppContext.get().client().auth()
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    updateLandingPage(value: string) {
        this.setState({savingLandingPage: true})
        AppContext.get().client().accounts().updateMyPreferences({landing_page: value}).then(result => {
            this.setState({user: result.user ?? this.state.user, savingLandingPage: false})
        }).catch(error => {
            this.setState({savingLandingPage: false})
            this.props.onFlashbarChange({items: [{type: 'error', header: 'Could not save landing page', content: error?.message ?? `${error}`, dismissible: true}]})
        })
    }


    getAddUserToGroupForm(): IdeaForm {
        return this.addUserToGroupForm.current!
    }

    getRemoveUserFromGroupForm(): IdeaForm {
        return this.removeUserFromGroupForm.current!
    }

    fetchUser(): Promise<boolean> {
        return new Promise<boolean>((resolve, reject) => {
            this.getAuthService().getUser().then(user => {
                this.setState({
                    user: user
                }, () => {
                    resolve(true)
                })
            }).catch(e => {
                console.error(e)
                reject(false)
            })
        })
    }

    fetchProjects(): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            this.getProjectsClient().getUserProjects({
                username: AppContext.get().auth().getUsername()
            }).then(result => {
                this.setState({
                    projects: result.projects ?? [],
                    projectsError: null
                }, () => {
                    resolve(true)
                })
            }).catch(e => {
                // null projects would leave the tab loading forever; record the error so the empty slot
                // can tell a failed fetch apart from a user who genuinely belongs to no projects.
                this.setState({
                    projects: [],
                    projectsError: e?.message ?? `${e}`
                }, () => {
                    this.props.onFlashbarChange({
                        items: [
                            {
                                type: 'error',
                                header: 'Failed to load your projects',
                                content: e?.message ?? `${e}`,
                                dismissible: true
                            }
                        ]
                    })
                    resolve(false)
                })
            })
        })
    }

    async fetchUsersInGroup() {
        let allUsers: User[] = []
        let cursor: string | undefined = undefined

        // Fetch all pages of users using cursor-based pagination
        do {
            try {
                const response: ListUsersInGroupResult = await this.getAuthClient().listUsersInGroup({
                    group_names: [this.state.user?.group_name!],
                    paginator: {
                        page_size: 1000,
                        cursor: cursor
                    }
                })

                // Add users from this page
                if (response.listing) {
                    allUsers.push(...response.listing)
                }

                // Get cursor for next page
                cursor = response.paginator?.cursor
            } catch (error) {
                console.error('Error fetching users in group:', error)
                this.setState({usersInGroupError: true})
                return false
            }
        } while (cursor) // Continue while there are more pages

        this.setState({
            usersInGroup: allUsers,
            usersInGroupError: false
        })
        return true
    }

    buildAddUserToGroupForm() {
        return <IdeaForm
            ref={this.addUserToGroupForm}
            name="add-user-to-group"
            title="Add people to your group"
            modal={true}
            modalSize="medium"
            onSubmit={() => {
                if (!this.getAddUserToGroupForm().validate()) {
                    return Promise.resolve(false)
                }
                let values: any = this.getAddUserToGroupForm().getValues()
                return this.getAuthClient().addUserToGroup(values).then(() => {
                    return this.fetchUsersInGroup().then(() => {
                        this.getAddUserToGroupForm().hideModal()
                        return true
                    })
                }).catch(error => {
                    this.getAddUserToGroupForm().setError(error.errorCode, error.message)
                    return false
                })
            }}
            params={[
                {
                    name: 'usernames',
                    title: 'Username',
                    description: 'Enter the usernames to add to your group',
                    multiple: true,
                    validate: {
                        required: true
                    }
                }
            ]}/>
    }

    buildRemoveUserFromGroupForm() {
        return <IdeaForm
            ref={this.removeUserFromGroupForm}
            name="remove-user-from-group"
            title="Remove people from your group"
            modal={true}
            modalSize="medium"
            onSubmit={() => {
                if (!this.getRemoveUserFromGroupForm().validate()) {
                    return Promise.resolve(false)
                }
                let values: any = this.getRemoveUserFromGroupForm().getValues()
                return this.getAuthClient().removeUserFromGroup(values).then(() => {
                    return this.fetchUsersInGroup().then(() => {
                        this.getRemoveUserFromGroupForm().hideModal()
                        return true
                    })
                }).catch(error => {
                    this.getRemoveUserFromGroupForm().setError(error.errorCode, error.message)
                    return false
                })
            }}
            params={[
                {
                    name: 'usernames',
                    title: 'Username',
                    description: 'Enter the usernames to remove from your group',
                    multiple: true,
                    validate: {
                        required: true
                    }
                }
            ]}/>
    }

    /** The same switches as Preferences in the account menu, which reads them afresh when it opens. */
    setTheme(darkMode: boolean, compactMode: boolean) {
        AppContext.get().setDarkMode(darkMode)
        AppContext.get().setCompactMode(compactMode)
        applyTheme(darkMode, compactMode)
        this.setState({darkMode, compactMode})
    }

    render() {

        const isPasswordRotationApplicable = () => {
            return AppContext.get().auth().isPasswordExpirationApplicable()
        }

        const getPasswordExpiresIn = () => {
            const expiresIn = AppContext.get().auth().getPasswordExpiresInDays()
            if (expiresIn > 0) {
                if (expiresIn > 1) {
                    return `${expiresIn} days`
                } else {
                    return `1 day`
                }
            }
            return 'Expired'
        }

        const getUsersInGroup = () => {
            const result: string[] = []
            if (this.state.usersInGroup) {
                const me = this.state.user?.username
                this.state.usersInGroup.forEach(user => {
                    if (user.username !== me) {
                        result.push(user.username!)
                    }
                })
            }
            return result
        }

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[{text: 'My account', href: ''}]}
                header={
                    <Header
                        variant="h1"
                        actions={
                            <SpaceBetween size="s" direction="horizontal">
                                <ButtonDropdown
                                    onItemClick={(event) => {
                                        if (event.detail.id === 'add-user-to-group') {
                                            this.getAddUserToGroupForm().showModal()
                                        } else if (event.detail.id === 'remove-user-from-group') {
                                            this.getRemoveUserFromGroupForm().showModal()
                                        }
                                    }}
                                    items={[
                                        {
                                            id: 'add-user-to-group',
                                            text: 'Add someone to my group'
                                        },
                                        {
                                            id: 'remove-user-from-group',
                                            text: 'Remove someone from my group'
                                        }
                                    ]}>My group</ButtonDropdown>
                                {/* with single sign-on the password belongs to the identity provider */}
                                {/* occasional, so a normal button: copper is for the page's task, and this page has none */}
                                {!Utils.isSsoEnabled() && <Button onClick={() => this.setState({changingPassword: true})}>Change password</Button>}
                            </SpaceBetween>
                        }
                    >My account</Header>}
                contentType={"default"}
                content={
                    <div>
                        <ChangePasswordDialog visible={!!this.state.changingPassword} onClose={() => this.setState({changingPassword: false})}/>
                        {this.buildAddUserToGroupForm()}
                        {this.buildRemoveUserFromGroupForm()}
                        <div className="acct-page">
                            <Container>
                                <Tabs
                                    tabs={[
                                        {
                                            id: 'profile',
                                            label: 'Profile',
                                            content: this.state.userError ? (
                                                <Alert type="error" action={<Button onClick={() => this.loadProfile()}>Retry</Button>}>Could not load your profile.</Alert>
                                            ) : (
                                                this.state.user && <div className="acct-profile">
                                                    <Fields items={[
                                                        // short values pair up on a phone; the long ones (and the date) take a row
                                                        ['Username', <span className="mono">{this.state.user.username}</span>],
                                                        ['Administrator', this.state.user.sudo ? 'Yes' : 'No'],
                                                        ['Email', this.state.user.email || '—', true],
                                                        ['Home directory', <span className="mono">{this.state.user.home_dir || '—'}</span>, true],
                                                        ['Shell', <span className="mono">{this.state.user.login_shell || '—'}</span>],
                                                        ...(isPasswordRotationApplicable() ? [['Password expires in', <span className="mono">{getPasswordExpiresIn()}</span>] as Field] : []),
                                                        ['Created', <span className="mono">{createdOn(this.state.user.created_on)}</span>, true]
                                                    ]}/>
                                                    <section className="acct-section" aria-labelledby="acct-linux">
                                                        <h3 id="acct-linux" className="acct-section__title">Linux account</h3>
                                                        <Fields items={[
                                                            ['User ID', <span className="mono">{this.state.user.uid ?? '—'}</span>],
                                                            ['Group ID', <span className="mono">{this.state.user.gid ?? '—'}</span>],
                                                            ['Group', <span className="mono">{this.state.user.group_name || '—'}</span>],
                                                            ['Other people in my group', this.state.usersInGroupError ? 'Could not load group members.'
                                                                : this.state.usersInGroup == null ? 'Reading…' : getUsersInGroup().join(', ') || 'None', true]
                                                        ]}/>
                                                    </section>
                                                    <section className="acct-section" aria-labelledby="acct-preferences">
                                                        <h3 id="acct-preferences" className="acct-section__title acct-section__title--caption">Preferences</h3>
                                                        <p className="acct-section__caption">Dark mode and compact mode are saved in this browser.</p>
                                                        <div className="acct-landing">
                                                            <FormField label="Landing page" description="Where the portal opens after you sign in.">
                                                                <Select
                                                                    selectedOption={landingOptions().find(option => option.value === (this.state.user?.landing_page || '')) ?? LANDING_OPTIONS[0]}
                                                                    onChange={event => this.updateLandingPage(event.detail.selectedOption.value ?? '')}
                                                                    options={landingOptions()}
                                                                    disabled={this.state.savingLandingPage}
                                                                />
                                                            </FormField>
                                                            <Toggle checked={this.state.darkMode ?? AppContext.get().isDarkMode()} description="Dark is the default. Light is for bright rooms."
                                                                onChange={event => this.setTheme(event.detail.checked, this.state.compactMode ?? AppContext.get().isCompactMode())}>Dark mode</Toggle>
                                                            <Toggle checked={this.state.compactMode ?? AppContext.get().isCompactMode()} description="Shorter table rows and tighter panels."
                                                                onChange={event => this.setTheme(this.state.darkMode ?? AppContext.get().isDarkMode(), event.detail.checked)}>Compact mode</Toggle>
                                                        </div>
                                                    </section>
                                                </div>
                                            )
                                        },
                                        {
                                            id: 'projects',
                                            label: 'Projects',
                                            content: (
                                                <Table
                                                    variant="embedded"
                                                    items={this.state.projects ?? []}
                                                    loading={this.state.projects === null}
                                                    loadingText="Reading your projects"
                                                    columnDefinitions={(this.state.bedrockEnabled) ? [...MY_PROJECTS_TABLE_COLUMN_DEFINITIONS, MY_PROJECTS_BEDROCK_COLUMN_DEFINITION] : MY_PROJECTS_TABLE_COLUMN_DEFINITIONS}
                                                    empty={this.state.projectsError
                                                        ? <Box textAlign="center" color="inherit">
                                                            <Box variant="strong">Could not load your projects</Box>
                                                            <Box variant="p" color="inherit">{this.state.projectsError}</Box>
                                                            <Button onClick={() => this.setState({projects: null, projectsError: null}, () => this.fetchProjects().finally())}>Retry</Button>
                                                        </Box>
                                                        : <Box textAlign="center" color="inherit">
                                                            <Box variant="strong">No projects</Box>
                                                            <Box variant="p" color="inherit">You are not a member of any project.</Box>
                                                        </Box>}
                                                />
                                            )
                                        }
                                    ]}
                                />
                            </Container>
                            <ApiTokens/>
                        </div>
                    </div>
                }/>
        )
    }
}

export default withRouter(AccountSettings)
