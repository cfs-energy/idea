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

import {TableProps} from "../../ui";
import {HpcApplication} from '../../client/data-model'
import IdeaListView from "../../components/list-view";
import {SchedulerAdminClient} from "../../client";
import {AppContext} from "../../common";
import IdeaConfirm from "../../components/modals";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import Utils from "../../common/utils";
import {withRouter} from "../../navigation/navigation-utils";
import {Box, usePhone} from "../../ui";
import {DateCell, ProjectSummary} from "./hpc-cells";
import {listAllProjects} from "./hpc-utils";
import "./hpc.css";


export interface HpcApplicationsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
    phone?: boolean
}

export interface HpcApplicationsState {
    applicationSelected: boolean
    // how many enabled projects there are: a form open to all of them says "All projects"
    totalProjects?: number
}

/** An application's title, with its thumbnail beside it when it has one. A placeholder box on every row
 * said nothing and took a column. */
function ApplicationTitle({application}: {application: HpcApplication}) {
    const image = application.thumbnail_data || application.thumbnail_url
    return <span className="hpc-app-title">
        {image && <img src={image} alt="" width={28} height={28}/>}
        <span>{application.title}</span>
    </span>
}

export const applicationColumns = (totalProjects?: number): TableProps.ColumnDefinition<HpcApplication>[] => [
    {
        id: 'title',
        header: 'Title',
        isRowHeader: true,
        cell: application => <ApplicationTitle application={application}/>,
        sortingField: 'title'
    },
    {
        id: 'projects',
        header: 'Projects',
        cell: application => <ProjectSummary projects={application.projects} total={totalProjects}/>,
        sortingComparator: (a, b) => (a.projects || []).length - (b.projects || []).length
    },
    {
        id: 'updated_on',
        header: 'Updated',
        cell: application => <DateCell value={application.updated_on}/>,
        sortingComparator: (a, b) => (a.updated_on ? new Date(a.updated_on).getTime() : 0) - (b.updated_on ? new Date(b.updated_on).getTime() : 0)
    }
]
export const APPLICATIONS_TABLE_COLUMN_DEFINITIONS = applicationColumns()

/** An application on a phone: its title, then its projects and when it last changed. */
export const APPLICATION_CARD_COLUMNS = ['title', '', 'projects', 'updated_on']

class HpcApplications extends Component<HpcApplicationsProps, HpcApplicationsState> {

    listing: RefObject<IdeaListView | null>
    deleteApplicationConfirmModal: RefObject<IdeaConfirm | null>

    constructor(props: HpcApplicationsProps) {
        super(props);
        this.listing = React.createRef()
        this.deleteApplicationConfirmModal = React.createRef()
        this.state = {
            applicationSelected: false
        }
    }

    componentDidMount() {
        listAllProjects(AppContext.get().client().projects())
            .then(projects => this.setState({totalProjects: projects.filter(project => project.enabled !== false).length}))
            .catch(() => undefined)
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getDeleteApplicationConfirmModal(): IdeaConfirm {
        return this.deleteApplicationConfirmModal.current!
    }

    isSelected(): boolean {
        return this.state.applicationSelected
    }

    getSelected(): HpcApplication | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    buildDeleteApplicationConfirmModal() {
        return (
            <IdeaConfirm ref={this.deleteApplicationConfirmModal}
                         title="Delete submission form"
                         confirmLabel="Delete"
                         dangerConfirm={true}
                         onConfirm={() => {
                             this.schedulerAdmin().deleteHpcApplication({
                                 application_id: this.getSelected()?.application_id
                             }).then(() => {
                                 this.getListing().fetchRecords()
                             }).catch(error => {
                                 this.getListing().setFlashMessage(`Failed to delete the submission form: ${error.message}`, 'error')
                             })
                         }}>
                Delete the submission form <Box variant="strong">{this.getSelected()?.title}</Box>? People can no longer submit jobs with it. Jobs already submitted are not affected.
            </IdeaConfirm>
        )
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Submission forms"
                preferencesKey={'applications'}
                showPreferences={false}
                description="The forms people fill in to submit a job: each one's fields, its job script template and the projects that can use it."
                cardColumns={APPLICATION_CARD_COLUMNS}
                selectionType="single"
                primaryAction={{
                    id: 'create-project',
                    text: 'Create submission form',
                    onClick: () => {
                        this.props.navigate('/soca/applications/create')
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                // a phone shows the menu once a form is picked: disabled, it is a blank square
                secondaryActions={this.props.phone && !this.isSelected() ? [] : [
                    {
                        id: 'edit-application',
                        text: 'Edit submission form',
                        onClick: () => {
                            this.props.navigate(`/soca/applications/update?id=${this.getSelected()?.application_id}`)
                        }
                    },
                    {
                        id: 'delete-application',
                        text: 'Delete submission form',
                        onClick: () => {
                            this.getDeleteApplicationConfirmModal().show()
                        }
                    }
                ]}
                showPaginator={true}
                showFilters={true}
                filters={[
                    {
                        key: 'title'
                    }
                ]}
                onFilter={(filters) => {
                    const titleToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(titleToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'title',
                                like: titleToken
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        applicationSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        applicationSelected: true
                    }, () => {
                    })
                }}
                onFetchRecords={() => {
                    return this.schedulerAdmin().listHpcApplications({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator()
                    })
                }}
                columnDefinitions={applicationColumns(this.state.totalProjects)}
                defaultSortingColumn="title"
                defaultSortingDescending={false}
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
                        text: 'Images and applications',
                        href: '#/virtual-desktop/software-stacks'
                    },
                    {
                        text: 'Submission forms',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildDeleteApplicationConfirmModal()}
                        {this.buildListing()}
                    </div>
                }/>
        )
    }
}

function PhoneAwareHpcApplications(props: HpcApplicationsProps) {
    return <HpcApplications {...props} phone={usePhone()}/>
}

export default withRouter(PhoneAwareHpcApplications)
