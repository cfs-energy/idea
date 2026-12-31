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
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import IdeaListView from "../../components/list-view";
import Utils from "../../common/utils";
import {TableProps} from "../../ui";
import {HpcLicenseResource} from "../../client/data-model";
import {SchedulerAdminClient} from "../../client";
import {AppContext} from "../../common";
import IdeaForm from "../../components/form";
import {ClusterSettingsService} from "../../service";
import {Button, Popover, StatusIndicator, usePhone} from "../../ui";
import {withRouter} from "../../navigation/navigation-utils";
import {DateCell} from "./hpc-cells";
import "./hpc.css";

export interface HpcLicensesProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
    phone?: boolean
}

export interface HpcLicensesState {
    licenseResourceSelected: boolean
    createModalType: string
    showCreateForm: boolean
}

export const LICENSE_RESOURCES_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<HpcLicenseResource>[] = [
    {
        id: 'title',
        header: 'Title',
        isRowHeader: true,
        cell: resource => resource.title,
        sortingField: 'title'
    },
    {
        id: 'name',
        header: 'Resource name',
        cell: resource => <span className="mono">{resource.name}</span>,
        sortingField: 'name'
    },
    {
        id: 'reserved_count',
        header: 'Reserved',
        align: 'end',
        cell: resource => <span className="mono">{resource.reserved_count ?? 0}</span>,
        sortingComparator: (a, b) => (a.reserved_count || 0) - (b.reserved_count || 0)
    },
    {
        id: 'available_count',
        header: 'Available',
        cardSpan: 'full',
        // the value says "18 available" itself: a label above it says it twice
        cardLabel: false,
        cell: resource => <CheckLicenseAvailability resource_name={resource.name!}/>
    },
    {
        id: 'created_on',
        header: 'Created',
        // the least needed column steps aside on a narrow table
        hideBelow: 900,
        cell: resource => <DateCell value={resource.created_on}/>,
        sortingComparator: (a, b) => (a.created_on ? new Date(a.created_on).getTime() : 0) - (b.created_on ? new Date(b.created_on).getTime() : 0)
    }
]

/** A license on a phone: its title over its resource name, then reserved and the availability check. */
export const LICENSE_CARD_COLUMNS = ['title', 'name', 'reserved_count', 'available_count']

interface CheckLicenseAvailabilityProps {
    resource_name: string
}

interface CheckLicenseAvailabilityState {
    error_message: string
    available_count: number
    status?: boolean
    loading: boolean
}

class CheckLicenseAvailability extends Component<CheckLicenseAvailabilityProps, CheckLicenseAvailabilityState> {
    constructor(props: CheckLicenseAvailabilityProps) {
        super(props);
        this.state = {
            available_count: 0,
            status: undefined,
            error_message: '',
            loading: true
        }
    }

    getAvailableCount() {
        if (typeof this.state.status === 'undefined') {
            return <StatusIndicator type="pending">Not checked</StatusIndicator>
        } else {
            if (this.state.status) {
                if (this.state.available_count === 0) {
                    return <StatusIndicator type={"warning"}>None available</StatusIndicator>
                } else {
                    return <StatusIndicator type={"success"}><span className="mono">{this.state.available_count}</span> available</StatusIndicator>
                }
            } else {
                return (<Popover
                    dismissButton={false}
                    position="top"
                    size="small"
                    triggerType="custom"
                    content={this.state.error_message}
                >
                    <StatusIndicator type={"error"}>Failed</StatusIndicator>
                </Popover>)
            }
        }
    }

    // availability is the page's main number: read it on load rather than waiting for a click
    componentDidMount() {
        this.checkAvailability()
    }

    checkAvailability = () => {
        this.setState({
            loading: true
        }, () => {
            AppContext.get().client().schedulerAdmin().checkHpcLicenseResourceAvailability({
                name: this.props.resource_name
            }).then(result => {
                this.setState({
                    available_count: Utils.asNumber(result.available_count, 0),
                    status: true,
                    loading: false
                })
            }).catch(error => {
                this.setState({
                    status: false,
                    error_message: error.message,
                    loading: false
                })
            })
        })
    }

    render() {
        return (
            <div>
                {!this.state.loading && <div>
                    {/* the count and a small check-again button on one line, at every width */}
                    <span className="hpc-license-check">{this.getAvailableCount()}<Button variant="icon" iconName="refresh" ariaLabel={`Check ${this.props.resource_name} again`} onClick={this.checkAvailability}/></span>
                </div>}
                {this.state.loading && <StatusIndicator type="loading">Checking</StatusIndicator>}
            </div>
        )
    }
}

class HpcLicenses extends Component<HpcLicensesProps, HpcLicensesState> {

    listing: RefObject<IdeaListView | null>
    createForm: RefObject<IdeaForm | null>

    constructor(props: HpcLicensesProps) {
        super(props);
        this.listing = React.createRef()
        this.createForm = React.createRef()
        this.state = {
            licenseResourceSelected: false,
            createModalType: '',
            showCreateForm: false
        }
    }

    isSelected(): boolean {
        return this.state.licenseResourceSelected
    }

    getSelected(): HpcLicenseResource | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getCreateForm(): IdeaForm {
        return this.createForm.current!
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    clusterSettings(): ClusterSettingsService {
        return AppContext.get().getClusterSettingsService()
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                preferencesKey={'licenses'}
                showPreferences={false}
                title="Licenses"
                description="License features jobs can ask for. Availability is checked live with each license's own script."
                cardColumns={LICENSE_CARD_COLUMNS}
                selectionType="single"
                primaryAction={{
                    id: 'create-license-resource',
                    text: 'Add license',
                    onClick: () => {
                        this.props.navigate('/soca/licenses/create')
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                // a phone shows the menu once a license is picked: disabled, it is a blank square
                secondaryActions={this.props.phone && !this.isSelected() ? [] : [
                    {
                        id: 'edit-license-resource',
                        text: 'Edit license',
                        onClick: () => {
                            this.props.navigate(`/soca/licenses/update?name=${this.getSelected()?.name}`)
                        }
                    }
                ]}
                showPaginator={true}
                showFilters={true}
                filters={[
                    {
                        key: 'name'
                    }
                ]}
                onFilter={(filters) => {
                    const licenseResourceNameToken = Utils.asString(filters[0].value).trim().toLowerCase()
                    if (Utils.isEmpty(licenseResourceNameToken)) {
                        return []
                    } else {
                        return [
                            {
                                key: 'name',
                                like: licenseResourceNameToken
                            }
                        ]
                    }
                }}
                onRefresh={() => {
                    this.setState({
                        licenseResourceSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.setState({
                        licenseResourceSelected: true
                    }, () => {
                    })
                }}
                onFetchRecords={() => {
                    return this.schedulerAdmin().listHpcLicenseResources({
                        filters: this.getListing().getFilters(),
                        paginator: this.getListing().getPaginator(),
                        date_range: this.getListing().getDateRange()
                    })
                }}
                columnDefinitions={LICENSE_RESOURCES_TABLE_COLUMN_DEFINITIONS}
                defaultSortingColumn="name"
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
                        text: 'Manage jobs',
                        href: '#/soca/active-jobs'
                    },
                    {
                        text: 'Licenses',
                        href: ''
                    }
                ]}
                content={
                    this.buildListing()
                }/>
        )
    }
}

function PhoneAwareHpcLicenses(props: HpcLicensesProps) {
    return <HpcLicenses {...props} phone={usePhone()}/>
}

export default withRouter(PhoneAwareHpcLicenses)
