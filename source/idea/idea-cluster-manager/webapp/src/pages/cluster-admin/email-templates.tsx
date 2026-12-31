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
import {EMAIL_TEMPLATE_NAME_PATTERN} from "../../common/form-patterns";
import React, {Component, RefObject} from "react";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import IdeaListView from "../../components/list-view";
import IdeaForm from "../../components/form";
import {EmailTemplate} from "../../client/data-model";
import {EmailTemplatesClient} from "../../client";
import {AppContext} from "../../common";
import {ClusterSettingsService} from "../../service";
import Utils from "../../common/utils";
import {Button, TableProps} from "../../ui";
import {EmbeddedPageContext} from "../../components/app-layout/embedded-page-context";
import "./admin.css";
import {withRouter} from "../../navigation/navigation-utils";

export interface EmailTemplatesProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface EmailTemplatesState {
    editing: EmailTemplate | null
    createModalType: string
    showCreateForm: boolean
}

// a long template id breaks after its dots and hyphens, never inside a word
const templateId = (name?: string) => <span className="mono settings-template">{(name ?? '').split(/(?<=[.-])/).map((part, index) => <React.Fragment key={index}>{index > 0 && <wbr/>}{part}</React.Fragment>)}</span>;

// the title opens the editor, so the list needs no row selection and no Actions menu
const emailTemplateColumns = (edit: (template: EmailTemplate) => void): TableProps.ColumnDefinition<EmailTemplate>[] => [
    {
        id: 'title',
        header: 'Template',
        cell: template => <div className="email-template-cell">
            <Button variant="inline-link" ariaLabel={`Edit ${template.title ?? template.name}`} onClick={() => edit(template)}>{template.title || template.name}</Button>
            <div className="email-template-cell__name">{templateId(template.name)}</div>
        </div>,
        sortingField: 'title',
        isRowHeader: true,
        minWidth: 240
    },
    {
        id: 'type',
        header: 'Type',
        cell: template => template.template_type,
        sortingField: 'template_type',
        // every template is jinja2 today; the column stays one preference away
        hiddenByDefault: true
    },
    {
        id: 'updated_on',
        header: 'Updated',
        width: 140,
        cell: template => template.updated_on ? <span className="mono" title={new Date(template.updated_on).toLocaleString()}>{new Date(template.updated_on).toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'})}</span> : '—',
        sortingComparator: (a, b) => {
            const dateA = a.updated_on ? new Date(a.updated_on).getTime() : 0;
            const dateB = b.updated_on ? new Date(b.updated_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

class EmailTemplates extends Component<EmailTemplatesProps, EmailTemplatesState> {
    static contextType = EmbeddedPageContext
    declare context: boolean

    listing: RefObject<IdeaListView | null>
    private openedFromLink = false
    createForm: RefObject<IdeaForm | null>

    constructor(props: EmailTemplatesProps) {
        super(props);
        this.listing = React.createRef()
        this.createForm = React.createRef()
        this.state = {
            editing: null,
            createModalType: '',
            showCreateForm: false
        }
    }

    emailTemplates(): EmailTemplatesClient {
        return AppContext.get().client().emailTemplates()
    }

    getSelected(): EmailTemplate | null {
        return this.state.editing
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getCreateForm(): IdeaForm {
        return this.createForm.current!
    }

    clusterSettings(): ClusterSettingsService {
        return AppContext.get().getClusterSettingsService()
    }

    showCreateForm(type: string) {
        this.setState({
            showCreateForm: true,
            createModalType: type
        }, () => {
            this.getCreateForm().showModal()
        })
    }

    hideCreateForm() {
        this.setState({
            showCreateForm: false,
            createModalType: '',
            editing: null
        })
    }

    buildCreateEmailTemplateForm() {
        let values = undefined
        const isUpdate = this.state.createModalType === 'update'

        if (isUpdate) {
            const selected = this.getSelected()
            if (selected != null) {
                values = {
                    ...selected
                }
            }
        }
        return (this.state.showCreateForm &&
            <IdeaForm ref={this.createForm}
                      name="create-update-email-template"
                      modal={true}
                      modalSize="medium"
                      title={(isUpdate) ? 'Update Email Template' : 'Create new Email Template'}
                      values={values}
                      onSubmit={() => {
                          if (!this.getCreateForm().validate()) {
                              return
                          }
                          const values = this.getCreateForm().getValues()
                          let createOrUpdate
                          if (isUpdate) {
                              createOrUpdate = (request: any) => this.emailTemplates().updateEmailTemplate(request)
                              values.name = this.getSelected()?.name
                          } else {
                              createOrUpdate = (request: any) => this.emailTemplates().createEmailTemplate(request)
                          }
                          return createOrUpdate({
                              template: {...values, template_type: 'jinja2'}
                          }).then(() => {
                              this.hideCreateForm()
                              this.getListing().fetchRecords()
                          }).catch(error => {
                              this.getCreateForm().setError(error.errorCode, error.message)
                          })
                      }}
                      onCancel={() => {
                          this.hideCreateForm()
                      }}
                      params={[
                          {
                              name: 'title',
                              title: 'Title',
                              description: 'A title for the template.',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'name',
                              title: 'Template Name',
                              description: 'A unique template name.',
                              help_text: 'Use 3–32 lowercase letters, digits, dots, underscores or hyphens.',
                              data_type: 'str',
                              param_type: 'text',
                              readonly: isUpdate,
                              validate: {
                                  required: true,
                                  regex: EMAIL_TEMPLATE_NAME_PATTERN,
                                  message: 'Use at least 3 lowercase letters, digits, dots, underscores or hyphens.'
                              } as IdeaFormValidate
                          },
                          {
                              name: 'template_type',
                              title: 'Type',
                              readonly: true,
                              description: 'Templates use Jinja2.',
                              data_type: 'str',
                              param_type: 'select',
                              choices: [
                                  {
                                      title: 'Jinja2',
                                      value: 'jinja2'
                                  }
                              ],
                              default: 'jinja2',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'subject',
                              title: 'Email Subject',
                              description: 'Enter the email subject',
                              data_type: 'str',
                              param_type: 'text',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              name: 'body',
                              title: 'Email Body',
                              description: 'Enter email template body',
                              data_type: 'str',
                              param_type: 'text',
                              multiline: true,
                              validate: {
                                  required: true
                              }
                          }
                      ]}
            />
        )
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Email templates"
                description="Create and edit notification templates. Select a title to edit it."
                hideTitle={this.context}
                // inside Settings the section already frames it: no panel inside the panel
                variant={this.context ? 'embedded' : undefined}
                preferencesKey={'email-templates'}
                showPreferences={false}
                primaryAction={{
                    id: 'create-email-template',
                    text: 'Create email template',
                    onClick: () => {
                        this.showCreateForm('create')
                    }
                }}
                showPaginator={true}
                showFilters={true}
                filters={[
                    {
                        key: 'name'
                    }
                ]}
                onFilter={(filters) => {
                    const emailTemplateNameToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(emailTemplateNameToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'name',
                                like: emailTemplateNameToken
                            }
                        ]
                    }
                }}
                onRefresh={() => this.getListing().fetchRecords()}
                onFetchRecords={() => {
                    return this.emailTemplates().listEmailTemplates({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator(),
                        date_range: this.getListing().getDateRange()
                    })
                }}
                columnDefinitions={emailTemplateColumns(template => this.setState({editing: template}, () => this.showCreateForm('update')))}
                cardColumns={['title', 'updated_on']}
                onRecordsFetched={listing => {
                    // a notification row links here with ?template=<id>: open that template's editor once
                    const wanted = this.props.searchParams?.get('template')
                    const match = wanted && !this.openedFromLink ? listing.find((item: EmailTemplate) => item.name === wanted) : undefined
                    if (match) {
                        this.openedFromLink = true
                        this.setState({editing: match}, () => this.showCreateForm('update'))
                    }
                }}
                defaultSortingColumn="updated_on"
                defaultSortingDescending={true}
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
                        text: 'Email templates',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildCreateEmailTemplateForm()}
                        {this.buildListing()}
                    </div>
                }/>
        )
    }
}

export default withRouter(EmailTemplates)
