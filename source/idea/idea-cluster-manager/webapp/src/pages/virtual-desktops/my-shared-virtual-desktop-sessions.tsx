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

import {Alert, Box, Button, Link, SegmentedControl, SpaceBetween, Spinner} from "../../ui";
import {AppContext} from "../../common";
import {
    VirtualDesktopSession,
    VirtualDesktopSessionPermission
} from '../../client/data-model'
import {VirtualDesktopClient} from '../../client';
import Utils from "../../common/utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {TableProps} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import "./desktops.css";
import {ListSummary, stateRank} from "./components/list-summary";
import IdeaListView from "../../components/list-view";
import VirtualDesktopSessionStatusIndicator from "./components/virtual-desktop-session-status-indicator";
import {withRouter} from "../../navigation/navigation-utils";
import {downloadDcvFile, getConnectionInfo, openInNewTab, POPUP_BLOCKED_MESSAGE} from "./desktop-connection";
import VirtualDesktopSessionCard from "./components/virtual-desktop-session-card";
import {DcvClientHelpModal} from "./components/dcv-client-help-modal";

export interface MySharedVirtualDesktopProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface MySharedVirtualDesktopsState {
    listed?: VirtualDesktopSessionPermission[]
    // cards by default, like My desktops; the table stays as a list view with its filters
    view: 'cards' | 'list'
    loading: boolean
    loadFailed?: boolean
    helpFor?: VirtualDesktopSession
}

const DAY_MS = 86400000

/** A share as the desktop card reads a session: the same card My desktops shows, without the owner's controls. */
export function sharedAsSession(share: VirtualDesktopSessionPermission): VirtualDesktopSession {
    return {
        idea_session_id: share.idea_session_id,
        name: share.idea_session_name,
        owner: share.idea_session_owner,
        state: share.idea_session_state,
        base_os: share.idea_session_base_os,
        type: share.idea_session_type,
        hibernation_enabled: share.idea_session_hibernation_enabled,
        failure_reason: share.failure_reason,
        created_on: share.idea_session_created_on,
        software_stack: {base_os: share.idea_session_base_os},
        server: {instance_type: share.idea_session_instance_type}
    } as VirtualDesktopSession
}

class MySharedVirtualDesktopSessions extends Component<MySharedVirtualDesktopProps, MySharedVirtualDesktopsState> {
    VIRTUAL_DESKTOP_SHARED_SESSIONS_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<VirtualDesktopSessionPermission>[] = [
        {
            id: 'name',
            header: 'Name',
            isRowHeader: true,
            cell: e => e.idea_session_name,
            sortingField: 'idea_session_name'
        },
        {
            id: 'state',
            header: 'State',
            cell: e => <VirtualDesktopSessionStatusIndicator state={e.idea_session_state!} hibernation_enabled={e.idea_session_hibernation_enabled!}/>,
            // ready first, then what is on its way, then stopped: what you can open leads
            sortingComparator: (a, b) => stateRank(a.idea_session_state) - stateRank(b.idea_session_state)
        },
        {
            id: 'connect-session',
            header: 'Connect',
            // the "not running" sentences wrap in a narrow column, so Size and Access ends still fit at 820
            width: 180,
            cell: e => {
                if (e.idea_session_state === 'STOPPED') {
                    return <span className="vd-quiet vd-wrap">Not running. Ask {e.idea_session_owner} to start it.</span>
                }
                if (e.idea_session_state !== 'READY') {
                    return <span className="vd-quiet vd-wrap">{e.idea_session_state === 'ERROR' ? `Failed. Ask ${e.idea_session_owner} to look at it.` : 'Starting up. Check back in a few minutes.'}</span>
                }
                return <span className="vd-connect vd-connect--stacked">
                    <Button iconName="external" iconAlign="right" ariaLabel={`Connect to ${e.idea_session_name}`} onClick={() => this.onConnect(e)}>Connect</Button>
                    <Link onFollow={() => this.onDownloadDcvSessionFile(e)} ariaLabel={`Download the DCV client file for ${e.idea_session_name}`}>DCV client file</Link>
                </span>
            }
        },
        {
            id: 'owner',
            header: 'Owner',
            cell: e => e.idea_session_owner,
            sortingField: 'idea_session_owner'
        },
        {
            id: 'base_os',
            cardHidden: true,
            // a mid-size screen keeps Size and Access ends in view instead
            hideBelow: 1180,
            header: 'Operating system',
            cell: e => Utils.getOsTitle(e.idea_session_base_os),
            sortingComparator: (a, b) => {
                const valueA = a.idea_session_base_os || '';
                const valueB = b.idea_session_base_os || '';
                return valueA.localeCompare(valueB);
            }
        },
        {
            id: 'instance_type',
            header: 'Size',
            cell: e => e.idea_session_instance_type ? <span className="mono">{e.idea_session_instance_type}</span> : <span className="vd-quiet">—</span>,
            sortingField: 'idea_session_instance_type'
        },
        {
            id: 'expiry',
            header: 'Access ends',
            // date over time when the column is tight, so the table fits at 820 without a hidden time
            cell: e => <span className="mono vd-wrap vd-wrap--date">{clusterDateTime(e.expiry_date)}</span>,
            sortingComparator: (a, b) => {
                const dateA = a.expiry_date ? new Date(a.expiry_date).getTime() : 0;
                const dateB = b.expiry_date ? new Date(b.expiry_date).getTime() : 0;
                return dateA - dateB;
            }
        }
    ]
    listing: RefObject<IdeaListView | null>

    constructor(props: MySharedVirtualDesktopProps) {
        super(props);
        this.listing = React.createRef()
        this.state = {view: 'cards', loading: true}
    }

    componentDidMount() {
        this.load()
    }

    // the cards read every current share at once; a person is rarely given more than a handful
    load = () => {
        this.setState({loading: true, loadFailed: false})
        this.getVirtualDesktopClient().listSharedPermissions({paginator: {page_size: 100}})
            .then(result => this.setState({listed: [...(result.listing ?? [])].sort((a, b) => stateRank(a.idea_session_state) - stateRank(b.idea_session_state)), loading: false}))
            .catch(() => this.setState({loading: false, loadFailed: true}))
    }

    shareOf = (session: VirtualDesktopSession) => this.state.listed?.find(share => share.idea_session_id === session.idea_session_id)

    buildCards() {
        const shares = this.state.listed ?? []
        if (this.state.loadFailed && !shares.length) {
            return <Alert type="error" action={<Button onClick={this.load}>Try again</Button>}>The desktops shared with you could not be loaded.</Alert>
        }
        if (!shares.length) {
            return this.state.loading
                ? <Box textAlign="center" padding={{top: 'xxl'}}><Spinner size="large" ariaLabel="Loading shared desktops"/></Box>
                : <Box textAlign="center" color="inherit" padding={{top: 'xxl', bottom: 's'}}>
                    <SpaceBetween size="xs">
                        <Box variant="strong">Nothing is shared with you</Box>
                        <Box color="text-body-secondary">When someone shares a desktop with you, it shows here until their access ends.</Box>
                    </SpaceBetween>
                </Box>
        }
        const connect = (session: VirtualDesktopSession) => {
            const share = this.shareOf(session)
            if (share) this.onConnect(share)
            return Promise.resolve(true)
        }
        const download = (session: VirtualDesktopSession) => {
            const share = this.shareOf(session)
            if (share) this.onDownloadDcvSessionFile(share)
            return Promise.resolve(true)
        }
        return <>
            <ul className="vd-grid" aria-busy={this.state.loading || undefined}>
                {shares.map(share => {
                    const session = sharedAsSession(share)
                    const ends = share.expiry_date ? new Date(share.expiry_date).getTime() : NaN
                    const soon = Number.isFinite(ends) && ends - Date.now() < DAY_MS
                    return <li key={share.idea_session_id}>
                        <VirtualDesktopSessionCard isSharedSession isActiveDirectory={false} virtualDesktopClient={this.getVirtualDesktopClient()} session={session}
                            previewFailed="No preview of a shared desktop. You can still connect."
                            note={share.expiry_date ? <span className={soon ? 'vd-card__soon' : undefined}>Access ends <span className="mono">{clusterDateTime(share.expiry_date)}</span></span> : undefined}
                            onLaunchSession={connect} onDownloadDcvSessionFile={download}
                            onConnectHelp={helpFor => new Promise<boolean>(resolve => this.setState({helpFor}, () => resolve(true)))}/>
                    </li>
                })}
            </ul>
            {this.state.helpFor && <DcvClientHelpModal session={this.state.helpFor} visible onDismiss={() => this.setState({helpFor: undefined})}
                onLaunchSession={connect} onDownloadDcvSessionFile={download}/>}
        </>
    }

    private getInfo(permission: VirtualDesktopSessionPermission) {
        return getConnectionInfo(this.getVirtualDesktopClient(), {
            idea_session_id: permission.idea_session_id,
            idea_session_owner: permission.idea_session_owner,
            username: AppContext.get().auth().getUsername()
        })
    }

    private showError(content: string) {
        this.props.onFlashbarChange({
            items: [{content, type: 'error', dismissible: true}]
        })
    }

    onConnect = (permission: VirtualDesktopSessionPermission) => {
        this.getInfo(permission).then(info => {
            if (!openInNewTab(info)) {
                this.showError(POPUP_BLOCKED_MESSAGE)
            }
        }).catch(error => {
            this.showError(`Could not connect to ${permission.idea_session_name}: ${error?.message ?? 'Try again, or ask the owner.'}`)
        })
    }

    onDownloadDcvSessionFile = (permission: VirtualDesktopSessionPermission) => {
        this.getInfo(permission).then(info => downloadDcvFile(info, `Shared_Desktop_${permission.idea_session_name}`)).catch(error => {
            this.showError(`Could not download the DCV client file for ${permission.idea_session_name}: ${error?.message ?? 'Try again, or ask the owner.'}`)
        })
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    getVirtualDesktopClient(): VirtualDesktopClient {
        return AppContext.get().client().virtualDesktop()
    }

    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="Shared with you"
                showPreferences={true}
                preferencesKey={'shared-desktops'}
                description="Desktops other people shared with you, until their access ends."
                showPaginator={true}
                onRefresh={() => {
                    this.getListing().fetchRecords()
                }}
                showFilters={true}
                filterType="select"
                selectFilters={[
                    {
                        name: '$all',
                    },
                    {
                        name: 'idea_session_state',
                        choices: [
                            {
                                title: 'Any state',
                                value: ''
                            },
                            {
                                title: 'Ready',
                                value: 'READY'
                            },
                            {
                                title: 'Setting up: provisioning',
                                value: 'PROVISIONING'
                            },
                            {
                                title: 'Setting up: creating',
                                value: 'CREATING'
                            },
                            {
                                title: 'Setting up: initializing',
                                value: 'INITIALIZING'
                            },
                            {
                                title: 'Starting',
                                value: 'RESUMING'
                            },
                            {
                                title: 'Stopping',
                                value: 'STOPPING'
                            },
                            {
                                title: 'Stopped',
                                value: 'STOPPED'
                            },
                            {
                                title: 'Terminating',
                                value: 'DELETING'
                            },
                            {
                                title: 'Failed',
                                value: 'ERROR'
                            }
                        ]
                    },
                    {
                        name: 'idea_session_base_os',
                        choices: [
                            {
                                title: 'Any OS',
                                value: ''
                            },
                            {
                                title: 'Amazon Linux 2023',
                                value: 'amazonlinux2023'
                            },
                            {
                                title: 'Amazon Linux 2',
                                value: 'amazonlinux2'
                            },
                            {
                                title: 'Windows 2019',
                                value: 'windows2019'
                            },
                            {
                                title: 'Windows 2022',
                                value: 'windows2022'
                            },
                            {
                                title: 'Windows 2025',
                                value: 'windows2025'
                            },
                            {
                                title: 'RHEL 8',
                                value: 'rhel8'
                            },
                            {
                                title: 'RHEL 9',
                                value: 'rhel9'
                            },
                            {
                                title: 'RHEL 10',
                                value: 'rhel10'
                            },
                            {
                                title: 'Rocky 8',
                                value: 'rocky8'
                            },
                            {
                                title: 'Rocky 9',
                                value: 'rocky9'
                            },
                            {
                                title: 'Rocky 10',
                                value: 'rocky10'
                            },
                            {
                                title: 'Ubuntu 22.04',
                                value: 'ubuntu2204'
                            },
                            {
                                title: 'Ubuntu 24.04',
                                value: 'ubuntu2404'
                            },
                            {
                                title: 'Ubuntu 26.04',
                                value: 'ubuntu2604'
                            }
                        ]
                    }
                ]}
                onFilter={(filters) => {
                    return filters
                }}
                onFetchRecords={() => {
                    return this.getVirtualDesktopClient()
                        .listSharedPermissions({
                            filters: this.getListing().getFilters(),
                            paginator: this.getListing().getPaginator()
                        })
                }}
                columnDefinitions={this.VIRTUAL_DESKTOP_SHARED_SESSIONS_TABLE_COLUMN_DEFINITIONS}
                defaultSortingColumn="state"
                defaultSortingDescending={false}
                onRecordsFetched={listing => this.setState({listed: listing})}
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
                        text: 'My desktops',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        <div className="vd-toolbar">
                            <SegmentedControl label="View" selectedId={this.state.view} onChange={({detail}) => this.setState({view: detail.selectedId as 'cards' | 'list'}, () => this.state.view === 'cards' && this.load())}
                                options={[{text: 'Cards', id: 'cards'}, {text: 'List', id: 'list'}]}/>
                            {this.state.view === 'cards' && <Button variant="normal" iconName="refresh" ariaLabel="Refresh shared desktops" loading={this.state.loading && !!this.state.listed} onClick={this.load}/>}
                        </div>
                        {this.state?.listed && this.state.listed.length > 0 && <ListSummary label="Desktops" parts={[
                            {label: 'Ready to open', tone: 'ok', count: this.state.listed.filter(entry => entry.idea_session_state === 'READY').length},
                            {label: 'Not ready yet', tone: 'muted', count: this.state.listed.filter(entry => entry.idea_session_state !== 'READY').length},
                            {label: 'Access ends within a day', tone: 'warn', count: this.state.listed.filter(entry => entry.expiry_date && new Date(entry.expiry_date).getTime() - Date.now() < 86400000).length}
                        ]}/>}
                        {this.state.view === 'cards' ? this.buildCards() : this.buildListing()}
                    </div>
                }/>
        )
    }
}

export default withRouter(MySharedVirtualDesktopSessions)
