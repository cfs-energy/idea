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
import {GROUP_OR_PROJECT_NAME_PATTERN, patternOrUnchanged, PROJECT_TITLE_PATTERN} from "../../common/form-patterns";
import React, {Component, RefObject} from "react";

import {Project, SocaUserInputChoice, SocaUserInputParamMetadata} from '../../client/data-model'
import IdeaListView, {IdeaListViewColumn} from "../../components/list-view";
import {AccountsClient, ProjectsClient} from "../../client";
import {AppContext} from "../../common";
import {Alert, Box, Button, Modal, Popover, SpaceBetween, StatusIndicator, TagEditor, TagEditorProps, formatMoney} from "../../ui";
import {GroupCell, groupsExport} from "../user-management/group-cell";
import './admin.css';
import IdeaForm from "../../components/form";
import Utils from "../../common/utils";
import dot from "../../common/dot";
import {Constants} from "../../common/constants";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {ListDate, TaskFailureStatus} from "../user-management/group-cell";

export interface ProjectsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface ProjectsState {
    projectSelected: boolean
    createProjectModalType: string // create or update
    showCreateProjectForm: boolean
    showTagEditor: boolean
    tags: TagEditorProps.Tag[]
    tagsValid: boolean
    tagsSaving: boolean
    tagsError: string
    bedrockEnabled: boolean
    bedrockCatalog: string[]
    bedrockUsageLoggingManaged: boolean
    settingsLoaded: boolean
}

/** One line: spend of limit, a thin bar, the share. A forecast past the limit is the only reason for a second line. */
export function BudgetCell({budget}: {budget: NonNullable<Project['budget']>}) {
    const spend = Utils.asNumber(budget.actual_spend?.amount, 0)
    const limit = Utils.asNumber(budget.budget_limit?.amount, 0)
    const forecast = budget.forecasted_spend?.amount == null ? undefined : Utils.asNumber(budget.forecasted_spend.amount, 0)
    const currency = budget.budget_limit?.unit ?? 'USD'
    const usage = limit > 0 ? (spend / limit) * 100 : 0
    const forecastOver = forecast != null && limit > 0 && forecast > limit
    const tone = usage > 100 ? 'over' : usage >= 90 ? 'near' : 'ok'
    return <div className="admin-budget">
        <div className="admin-budget__line">
            <span className="admin-num admin-budget__amount">{formatMoney(spend, currency)} <span className="admin-muted">of</span> {formatMoney(limit, currency)}</span>
            <span className={`admin-budget__bar admin-budget__bar--${tone}`} aria-hidden="true"><span style={{width: `${Math.min(100, usage)}%`}}/></span>
            <span className={`admin-num admin-budget__share admin-budget__share--${tone}`}>{limit > 0 ? `${Math.round(usage)}%` : '—'}</span>
        </div>
        {/* AWS Budgets' own forecast, named as such: the Costs pages project the month from billed spend, a different method */}
        {spend > limit && limit > 0 ? <div className="admin-budget__forecast admin-budget__forecast--over">Over by <span className="admin-num">{formatMoney(spend - limit, currency)}</span>
                {forecast != null && <> · AWS Budgets forecast <span className="admin-num">{formatMoney(forecast, currency)}</span></>}</div>
            : forecastOver ? <div className="admin-budget__forecast">AWS Budgets forecast <span className="admin-num">{formatMoney(forecast, currency)}</span>, over the limit</div>
            : forecast != null && <span className="ui-sr-only">AWS Budgets forecast {formatMoney(forecast, currency)}</span>}
    </div>
}

const PROJECT_TABLE_COLUMN_DEFINITIONS: IdeaListViewColumn<Project>[] = [
    {
        id: 'title',
        header: 'Title',
        cell: project => project.title,
        sortingField: 'title'
    },
    {
        id: 'name',
        header: 'Project code',
        cell: project => <span className="mono">{project.name}</span>,
        sortingField: 'name'
    },
    {
        id: 'enabled',
        header: 'Status',
        width: 140,
        // a status names itself ("● Enabled"): no label on a phone card
        cardLabel: false,
        cell: project => project.last_task_failure ? <TaskFailureStatus failure={project.last_task_failure} label="Change failed"/>
            : project.enabled ? <StatusIndicator type="success">Enabled</StatusIndicator> : <StatusIndicator type="stopped">Disabled</StatusIndicator>,
        sortingComparator: (a, b) => {
            const valueA = a.enabled ? 1 : 0;
            const valueB = b.enabled ? 1 : 0;
            return valueA - valueB;
        }
    },
    {
        id: 'budgets',
        header: 'Budget',
        minWidth: 240,
        cardSpan: 'full',
        cell: project => {
            if (project.enable_budgets) {
                if (project.budget) {
                    if (project.budget.is_missing) {
                        return <StatusIndicator type="error">Budget not found: {project.budget.budget_name}</StatusIndicator>
                    }
                    return <BudgetCell budget={project.budget}/>
                } else {
                    // Handle when budget is enabled but budget data is missing
                    return <StatusIndicator type="warning">Budget unavailable</StatusIndicator>
                }
            } else {
                return <span className="admin-muted">—</span>
            }
        },
        sortingComparator: (a, b) => {
            // Sort by budget usage percentage
            if (!a.enable_budgets && !b.enable_budgets) return 0;
            if (!a.enable_budgets) return -1;
            if (!b.enable_budgets) return 1;

            // Handle cases where budget is undefined
            if (!a.budget && !b.budget) return 0;
            if (!a.budget) return -1;
            if (!b.budget) return 1;

            const aSpend = Utils.asNumber(a.budget?.actual_spend?.amount, 0);
            const aLimit = Utils.asNumber(a.budget?.budget_limit?.amount, 0);
            const bSpend = Utils.asNumber(b.budget?.actual_spend?.amount, 0);
            const bLimit = Utils.asNumber(b.budget?.budget_limit?.amount, 0);

            const aUsage = aLimit > 0 ? (aSpend / aLimit) : 0;
            const bUsage = bLimit > 0 ? (bSpend / bLimit) : 0;

            return aUsage - bUsage;
        }
    },
    {
        id: 'ldap-group',
        header: 'Groups',
        hideBelow: 820,
        cell: project => <GroupCell groups={project.ldap_groups} empty="None"/>,
        exportValue: project => groupsExport(project.ldap_groups),
        sortingComparator: (a, b) => {
            const aGroups = a.ldap_groups || [];
            const bGroups = b.ldap_groups || [];
            return aGroups.length - bGroups.length;
        }
    },
    {
        id: 'updated_on',
        header: 'Updated',
        nowrap: true,
        hideBelow: 700,
        cell: project => <ListDate value={project.updated_on}/>,
        sortingComparator: (a, b) => {
            const dateA = a.updated_on ? new Date(a.updated_on).getTime() : 0;
            const dateB = b.updated_on ? new Date(b.updated_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

// shown only when bedrock.enabled. usageLoggingManaged (invocation_logging.manage_configuration
// off) makes a zero mean "not collected", not "no usage".
const BEDROCK_USAGE_HELP = "Tokens over the last 30 days, recorded by Amazon Bedrock model invocation logging and attributed to the project. The cost beside them is Bedrock spend from AWS Cost Explorer for the same 30 days and the project cost allocation tag, so it trails the tokens by about a day and is not backfilled for activity recorded before the tags were activated. Project budgets are still enforced per calendar month by AWS Budgets, and the breakdown per model and per user is on the AI Usage page."

// the header is a sort button, so the explanation's popover sits beside it, not inside it
const buildBedrockUsageColumn = (usageLoggingManaged: boolean): IdeaListViewColumn<Project> => ({
    id: 'bedrock-usage',
    header: 'AI usage',
    headerInfo: <Popover header="AI usage, last 30 days" content={BEDROCK_USAGE_HELP} dismissButton={false} triggerType="custom" position="bottom" size="large">
        <Button variant="inline-icon" iconName="status-info" ariaLabel="About AI usage"/>
    </Popover>,
    exportValue: project => String(Utils.asNumber(project.bedrock_usage?.total_tokens, 0)),
    minWidth: 220,
    cell: project => {
        if (!project.bedrock?.enabled) {
            return <span className="admin-muted">—</span>
        }
        const usage = project.bedrock_usage
        if (usage?.is_unavailable) {
            return <StatusIndicator type="warning">Usage unavailable</StatusIndicator>
        }
        const totalTokens = Utils.asNumber(usage?.total_tokens, 0)
        if (!usage || totalTokens === 0) {
            if (!usageLoggingManaged) {
                return (
                    <Popover
                        header="Usage may not be collected"
                        content="IDEA is not managing Amazon Bedrock model invocation logging for this account and region. Unless logging was configured outside IDEA to deliver to the cluster log group, no usage is recorded for any project, whether or not models were invoked."
                        triggerType="text"
                        dismissButton={false}
                    >
                        <span className="admin-muted">Not collected</span>
                    </Popover>
                )
            }
            return <span className="admin-muted">No usage recorded</span>
        }
        // no answer from cost explorer must never read as zero spend.
        const spendLabel = (usage.spend_is_unavailable || !usage.spend) ? 'cost unavailable' : `${Utils.getFormattedAmount(usage.spend)} (30d)`
        return (
            <SpaceBetween size="xxs" direction="vertical">
                <span className="admin-num">{totalTokens.toLocaleString()} tokens, {spendLabel}</span>
                <Box fontSize="body-s" color="text-body-secondary">
                    {Utils.asNumber(usage.invocations, 0).toLocaleString()} {Utils.asNumber(usage.invocations, 0) === 1 ? 'request' : 'requests'} in the last 30 days
                </Box>
            </SpaceBetween>
        )
    },
    sortingComparator: (a, b) => {
        return Utils.asNumber(a.bedrock_usage?.total_tokens, 0) - Utils.asNumber(b.bedrock_usage?.total_tokens, 0)
    }
})

class Projects extends Component<ProjectsProps, ProjectsState> {

    listing: RefObject<IdeaListView | null>
    createProjectForm: RefObject<IdeaForm | null>

    constructor(props: ProjectsProps) {
        super(props);
        this.listing = React.createRef()
        this.createProjectForm = React.createRef()
        this.state = {
            projectSelected: false,
            showCreateProjectForm: false,
            createProjectModalType: '',
            showTagEditor: false,
            tags: [],
            tagsValid: true,
            tagsSaving: false,
            tagsError: '',
            bedrockEnabled: false,
            bedrockCatalog: [],
            bedrockUsageLoggingManaged: true,
            settingsLoaded: false
        }
    }

    componentDidMount() {
        // getModuleSettings can throw synchronously before any promise exists; starting from
        // Promise.resolve() catches that too. bedrock defaults off, so a failure here should hide the column, not crash the page.
        Promise.resolve()
            .then(() => AppContext.get().getClusterSettingsService().getModuleSettings(Constants.MODULE_CLUSTER_MANAGER))
            .then(settings => {
                const catalog = dot.pick('bedrock.model_ids', settings)
                this.setState({
                    bedrockEnabled: Utils.asBoolean(dot.pick('bedrock.enabled', settings), false),
                    bedrockCatalog: Array.isArray(catalog) ? catalog : [],
                    bedrockUsageLoggingManaged: Utils.asBoolean(dot.pick('bedrock.invocation_logging.manage_configuration', settings), true),
                    settingsLoaded: true
                })
            })
            .catch(error => {
                console.error(error)
                this.setState({bedrockEnabled: false, bedrockCatalog: [], bedrockUsageLoggingManaged: true, settingsLoaded: true})
            })
    }

    projects(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    accounts(): AccountsClient {
        return AppContext.get().client().accounts()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getCreateProjectForm(): IdeaForm {
        return this.createProjectForm.current!
    }

    showCreateProjectForm(type: string) {
        this.setState({
            showCreateProjectForm: true,
            createProjectModalType: type
        }, () => {
            this.getCreateProjectForm().showModal()
        })
    }

    hideCreateProjectForm() {
        this.setState({
            showCreateProjectForm: false,
            createProjectModalType: ''
        })
    }

    isSelected(): boolean {
        return this.state.projectSelected
    }

    isSelectedProjectEnabled(): boolean {
        if (!this.isSelected()) {
            return false
        }
        const selectedProject = this.getSelected()
        if (selectedProject == null) {
            return false
        }
        if (selectedProject.enabled != null) {
            return selectedProject.enabled
        }
        return false
    }

    getSelected(): Project | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    // no params when the cluster feature flag is off: the project form then has no
    // Bedrock section at all.
    buildBedrockFormParams(): SocaUserInputParamMetadata[] {
        if (!this.state.bedrockEnabled) {
            return []
        }
        const choices: SocaUserInputChoice[] = this.state.bedrockCatalog.map((modelId) => {
            return {
                title: modelId,
                value: modelId
            }
        })
        return [
            {
                name: 'bedrock.enabled',
                title: 'Allow Amazon Bedrock',
                description: 'Project members can invoke the selected models from their virtual desktop sessions.',
                data_type: 'bool',
                param_type: 'confirm',
                default: false,
                validate: {
                    required: true
                }
            },
            {
                name: 'bedrock.model_ids',
                title: 'Models',
                description: 'The models this project can invoke.',
                help_text: 'Choices come from the approved models in Settings › AI access.',
                param_type: 'select',
                multiple: true,
                data_type: 'str',
                dynamic_choices: false,
                choices: choices,
                choices_empty_label: 'Model catalog is empty',
                validate: {
                    required: false
                },
                when: {
                    param: 'bedrock.enabled',
                    eq: true
                }
            }
        ]
    }

    buildCreateProjectForm() {
        let values = undefined
        const isUpdate = this.state.createProjectModalType === 'update'
        if (isUpdate) {
            const selected = this.getSelected()
            if (selected != null) {
                // params are addressed by flat dotted name, so each nested field must be spread out
                // explicitly - a missing entry defaults bedrock.enabled to false, silently disabling it on edit.
                values = {
                    ...selected,
                    'budget.budget_name': selected.budget?.budget_name,
                    'bedrock.enabled': selected.bedrock?.enabled ?? false,
                    'bedrock.model_ids': selected.bedrock?.model_ids ?? []
                }
            }
        }
        return (this.state.showCreateProjectForm &&
            <IdeaForm ref={this.createProjectForm}
                      name="create-update-project"
                      modal={true}
                      modalSize="medium"
                      title={(isUpdate) ? 'Edit project' : 'Create project'}
                      primaryCtaTitle={isUpdate ? 'Save changes' : 'Create project'}
                      values={values}
                      onSubmit={() => {
                          if (!this.getCreateProjectForm().validate()) {
                              return
                          }
                          const values = this.getCreateProjectForm().getValues()
                          let createOrUpdate
                          if (isUpdate) {
                              createOrUpdate = (request: any) => this.projects().updateProject(request)
                              values.project_id = this.getSelected()?.project_id
                          } else {
                              createOrUpdate = (request: any) => this.projects().createProject(request)
                          }
                          createOrUpdate({
                              project: values
                          }).then(() => {
                              this.setState({
                                  projectSelected: false
                              }, () => {
                                  this.hideCreateProjectForm()
                                  this.getListing().fetchRecords()
                              })
                          }).catch(error => {
                              this.getCreateProjectForm().setError(error.errorCode, error.message)
                          })
                      }}
                      onCancel={() => {
                          this.hideCreateProjectForm()
                      }}
                      onFetchOptions={(request) => {
                          if (request.param === 'ldap_groups') {
                              return this.accounts().listGroups({
                                  filters: [
                                      {
                                          key: 'group_type',
                                          eq: 'project'
                                      }
                                  ]
                              }).then(result => {
                                  const listing = result.listing!
                                  if (listing.length === 0) {
                                      return {
                                          listing: []
                                      }
                                  } else {
                                      const choices: SocaUserInputChoice[] = []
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
                          } else {
                              return Promise.resolve({
                                  listing: []
                              })
                          }

                      }}
                      params={[
                          {
                            name: 'title',
                            title: 'Title',
                            data_type: 'str',
                            param_type: 'text',
                            validate: {
                                required: true,
                                regex: PROJECT_TITLE_PATTERN,
                                  message: 'Use at least 3 letters, digits, spaces or hyphens.'
                            } as IdeaFormValidate
                          },
                          {
                              name: 'name',
                              title: 'Project code',
                              help_text: 'Lowercase letters, digits and hyphens. It cannot change later.',
                              data_type: 'str',
                              param_type: 'text',
                              readonly: isUpdate,
                              validate: {
                                  required: true,
                                  // the code cannot change on edit, so a stored code the rule would refuse is kept
                                  regex: patternOrUnchanged(GROUP_OR_PROJECT_NAME_PATTERN, isUpdate ? this.getSelected()?.name : undefined),
                                  message: 'Use at least 3 lowercase letters, digits or hyphens.'
                              } as IdeaFormValidate
                          },
                          {
                              name: 'description',
                              title: 'Description',
                              data_type: 'str',
                              param_type: 'text',
                              multiline: true
                          },
                          {
                              name: 'ldap_groups',
                              title: 'Groups (optional)',
                              description: 'Members of these groups work in the project.',
                              param_type: 'select',
                              multiple: true,
                              data_type: 'str',
                              validate: {
                                  required: false
                              },
                              dynamic_choices: true
                          },
                          {
                              name: 'enable_budgets',
                              title: 'Track an AWS budget',
                              data_type: 'bool',
                              param_type: 'confirm',
                              default: false,
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'budget.budget_name',
                              title: 'AWS budget name',
                              description: 'The budget as it is named in AWS Budgets.',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true
                              },
                              when: {
                                  param: 'enable_budgets',
                                  eq: true
                              }
                          },
                          ...this.buildBedrockFormParams()
                      ]}
            />
        )
    }

    buildTagEditor() {
        const onCancel = () => {
            if (!this.state.tagsSaving) this.hideTagEditor()
        }

        const onSubmit = () => {
            const project = this.getSelected()
            if (!project || !this.state.tagsValid || this.state.tagsSaving) {
                return
            }
            this.setState({tagsSaving: true, tagsError: ''})
            this.projects().updateProject({
                project: {
                    project_id: project.project_id,
                    tags: this.state.tags.filter(tag => !tag.markedForRemoval).map(tag => ({key: tag.key, value: tag.value}))
                }
            }).then(() => {
                this.props.onFlashbarChange({
                    items: [
                        {
                            type: 'success',
                            content: `Tags updated for project: ${project.name}`,
                            dismissible: true
                        }
                    ]
                })
                this.hideTagEditor()
                this.getListing().fetchRecords()
            }).catch(error => {
                // the modal stays open with the draft, so a retry does not mean typing it again
                this.setState({tagsSaving: false, tagsError: `Tags were not saved: ${error?.message ?? 'the request did not complete.'}`})
            })
        }

        return (
            <Modal
                size="large"
                visible={this.state.showTagEditor}
                onDismiss={onCancel}
                header={`Tags: ${this.getSelected()?.title ?? ''}`}
                footer={
                    <Box float="right">
                        <SpaceBetween direction="horizontal" size="xs">
                            <Button variant="link" disabled={this.state.tagsSaving} onClick={onCancel}>Cancel</Button>
                            <Button variant="primary" loading={this.state.tagsSaving} disabled={!this.state.tagsValid} onClick={onSubmit}>Submit</Button>
                        </SpaceBetween>
                    </Box>
                }
            >
                <SpaceBetween size="m">
                    {this.state.tagsError && <Alert type="error">{this.state.tagsError}</Alert>}
                    <TagEditor
                        tags={this.state.tags}
                        tagLimit={20}
                        onChange={event => this.setState({tags: [...event.detail.tags], tagsValid: event.detail.valid})}
                        i18nStrings={{addButton: 'Add new tag', removeButton: 'Remove'}}
                    />
                </SpaceBetween>
            </Modal>
        )
    }

    showTagEditor() {
        this.setState({
            showTagEditor: true,
            tags: (this.getSelected()?.tags ?? []).map(tag => ({key: tag.key ?? '', value: tag.value ?? '', existing: false})),
            tagsValid: true,
            tagsSaving: false,
            tagsError: ''
        })
    }

    hideTagEditor() {
        this.setState({
            showTagEditor: false,
            tags: [],
            tagsSaving: false,
            tagsError: ''
        })
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                preferencesKey={'projects'}
                showPreferences={false}
                title="All projects"
                description="Projects group users for budgets and cost reporting."
                selectionType="single"
                primaryAction={{
                    id: 'create-project',
                    text: 'Create project',
                    onClick: () => {
                        this.showCreateProjectForm('create')
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                secondaryActions={[
                    {
                        id: 'edit-project',
                        text: 'Edit project',
                        onClick: () => {
                            this.showCreateProjectForm('update')
                        }
                    },
                    {
                        id: 'update-tags',
                        text: 'Update tags',
                        onClick: () => {
                            this.showTagEditor()
                        }
                    },
                    // the consequential one goes last
                    {
                        id: 'toggle-enable-project',
                        text: (this.isSelectedProjectEnabled()) ? 'Disable project' : 'Enable project',
                        onClick: () => {
                            let enableOrDisable
                            if (this.isSelectedProjectEnabled()) {
                                enableOrDisable = (request: any) => this.projects().disableProject(request)
                            } else {
                                enableOrDisable = (request: any) => this.projects().enableProject(request)
                            }
                            enableOrDisable({
                                project_id: this.getSelected()?.project_id
                            }).then(() => {
                                this.getListing().fetchRecords()
                            }).catch(error => {
                                this.props.onFlashbarChange({
                                    items: [
                                        {
                                            type: 'error',
                                            content: `Could not ${this.isSelectedProjectEnabled() ? 'disable' : 'enable'} the project: ${error.message}`,
                                            dismissible: true
                                        }
                                    ]
                                })
                            })
                        }
                    }
                ]}
                showPaginator={true}
                showFilters={true}
                defaultSortingColumn="updated_on"
                defaultSortingDescending={true}
                filters={[
                    {
                        key: 'name'
                    }
                ]}
                onFilter={(filters) => {
                    const projectNameToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(projectNameToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'name',
                                like: projectNameToken
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        projectSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        projectSelected: true
                    })
                }}
                onRecordsFetched={() => {
                    // a fetch clears the row selection, so the actions must follow
                    this.setState({projectSelected: false})
                }}
                onFetchRecords={() => {
                    return this.projects().listProjects({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator(),
                        date_range: this.getListing().getDateRange()
                    })
                }}
                // the table renders while the module settings are still in flight; the
                // AI Usage column joins it once they say bedrock is enabled.
                columnDefinitions={(this.state.settingsLoaded && this.state.bedrockEnabled) ? [...PROJECT_TABLE_COLUMN_DEFINITIONS, buildBedrockUsageColumn(this.state.bedrockUsageLoggingManaged)] : PROJECT_TABLE_COLUMN_DEFINITIONS}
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
                        text: 'Projects',
                        href: ''
                    }
                ]}
                content={
                    <SpaceBetween size="s">
                        {this.buildCreateProjectForm()}
                        {this.buildTagEditor()}
                        {this.buildListing()}
                    </SpaceBetween>
                }/>
        )
    }
}

export default withRouter(Projects)
