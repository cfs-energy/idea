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

import {DesktopShellButton} from "./components/desktop-shell-button";
import React, {Component, RefObject} from "react";
import {TableProps} from "../../ui";
import {Alert, Badge, Box, Button, Link, usePhone} from "../../ui";
import {SocaFilter, SocaUserInputChoice, VirtualDesktopSession, VirtualDesktopSessionBatchResponsePayload, VirtualDesktopSessionState} from "../../client/data-model";
import IdeaListView from "../../components/list-view";
import {AppContext} from "../../common";
import {ProjectsClient, VirtualDesktopAdminClient} from '../../client'
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaConfirm from "../../components/modals";
import JsonTree from "./components/json-tree";
import "./desktops.css";
import {SessionStateSummary, SummaryReserve, byState} from "./components/list-summary";
import {clusterDateTime} from "./cluster-time";
import IdeaView from "../../components/modals/view";
import {IdeaAppLayoutProps} from "../../components/app-layout";
import IdeaForm from "../../components/form";
import IdeaAppLayout from "../../components/app-layout/app-layout";
import VirtualDesktopSessionStatusIndicator, {desktopStateLabel} from "./components/virtual-desktop-session-status-indicator";
import Utils, {isSunsetBaseOs, sunsetReplacementTitle} from "../../common/utils";
import {FlashbarProps} from "../../ui";
import VirtualDesktopCreateSessionForm from "./forms/virtual-desktop-create-session-form";
import {withRouter} from "../../navigation/navigation-utils";
import VirtualDesktopDCVClient from "../../client/virtual-desktop-dcv-client";
import {getConnectionInfo, openInNewTab, POPUP_BLOCKED_MESSAGE} from "./desktop-connection";
import {DesktopCosts, formatMoney, rateKey, readRatesForOwners, windowLabel} from "./desktop-costs";
import {RUNNING_STATES} from "./components/virtual-desktop-session-status-indicator";

export interface VirtualDesktopSessionsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

// The filters links from the overview carry: ?state=READY,STOPPED&base_os=..&instance_type=..&stack_id=..&q=..
// Only these keys pass through; values are matched exactly by the session listing API.
const URL_FILTER_KEYS = ['state', 'base_os', 'instance_type', 'stack_id']

export function urlFilters(params?: URLSearchParams): SocaFilter[] {
    if (!params) {
        return []
    }
    const filters: SocaFilter[] = URL_FILTER_KEYS.filter(key => params.get(key)).map(key => ({key, value: params.get(key)!.split(',')}))
    const text = params.get('q')
    return text ? [...filters, {key: '$all', value: text}] : filters
}

export interface VirtualDesktopSessionsState {
    showCreateSoftwareStackFromSessionForm: boolean
    sessionForSoftwareStack: VirtualDesktopSession | undefined
    projectChoices: SocaUserInputChoice[]
    sessionSelected: boolean
    forceStop: boolean
    forceTerminate: boolean
    sessionHealth: any
    showCreateSessionForm: boolean
    showCleanupExemptionForm: boolean
    showMoveProjectForm: boolean
    summaryKey?: number
    // the first page has arrived: the summary above the table waits for it, so the page never states counts while the table says loading
    listLoaded?: boolean
    costs?: Map<string, DesktopCosts>
}

export async function ownerCosts(sessions: VirtualDesktopSession[]): Promise<Map<string, DesktopCosts>> {
    return readRatesForOwners(sessions.map(session => session.owner).filter((owner): owner is string => !!owner))
}

/** "$0.98/h · $28.75" on one line: the rate while it runs, then this desktop's cost in the window the column
 *  head names; nothing known is a dash, never $0. */
export function DesktopCostCell({session, costs}: {session: VirtualDesktopSession, costs?: DesktopCosts}) {
    if (!costs) return <span className="vd-quiet">—</span>
    const rate = costs.rates.get(rateKey(session.server?.instance_type, session.base_os))
    const own = costs.bySession.get(session.idea_session_id ?? '')
    const running = RUNNING_STATES.includes(session.state ?? '')
    const showRate = running && rate !== undefined
    const showOwn = !!own && own.hours > 0
    if (!showRate && !showOwn) return <span className="vd-quiet">—</span>
    return <span className="vd-cost mono" title={showOwn ? `${formatMoney(own!.cost, costs.currency)}${own!.partial ? '+' : ''} ${windowLabel(costs.window)}` : undefined}>
        {showRate && <span className="vd-cost__rate">{formatMoney(rate!, costs.currency)}/h</span>}
        {showRate && showOwn && <span className="vd-cost__sep" aria-hidden="true"> · </span>}
        {showOwn && <span className="vd-cost__window">{formatMoney(own!.cost, costs.currency)}{own!.partial ? '+' : ''}<span className="ui-sr-only"> {windowLabel(costs.window)}</span></span>}
    </span>
}

/** The cost column's head names the window its second figure covers: "Cost, Dec" or "Cost, 30 days". */
export function costHeader(window?: string, now = new Date()): string {
    if (!window) return 'Cost'
    if (window === 'month') return `Cost, ${now.toLocaleDateString('en-US', {month: 'short'})}`
    return `Cost, ${window.replace(/^last_/, '').replace(/_/g, ' ')}`
}

// phones get cards, which leave some columns out: what must still show rides inside another cell
function PhoneOnly({className, children}: {className: string, children: React.ReactNode}) {
    return usePhone() ? <span className={className}>{children}</span> : null
}

function PhoneHidden({className, children}: {className: string, children: React.ReactNode}) {
    return usePhone() ? null : <span className={className}>{children}</span>
}

const VIRTUAL_DESKTOP_SESSIONS_TABLE_COLUMN_DEFINITIONS: TableProps.ColumnDefinition<VirtualDesktopSession>[
    ] = [
    {
        id: 'name',
        header: 'Name',
        isRowHeader: true,
        cell: e => <a className="vd-row-link" href={`/#/virtual-desktop/sessions/${e.idea_session_id}?owner=${e.owner}`}>{e.name}</a>,
        sortingField: "name"
    },
    {
        id: 'state',
        header: 'State',
        // a phone card gives the state the full width, so a failure reason under it is not squeezed into half
        cardSpan: 'full',
        cell: e => {
            return <span>
                <VirtualDesktopSessionStatusIndicator state={e.state!} hibernation_enabled={e.hibernation_enabled!}/>
                {e.cleanup_exempt && <span> <Badge color="grey">Cleanup exempt</Badge></span>}
                {/* the reason rides under Failed at every width: a column of its own was covered by the pinned Cost column */}
                {e.state === 'ERROR' && e.failure_reason && <span className="vd-failure" title={e.failure_reason}>{e.failure_reason}</span>}
            </span>
        },
        sortingField: "state"
    },
    {
        id: 'owner',
        hideBelow: 900,
        header: 'Owner',
        cell: e => e.owner,
        sortingField: "owner"
    },
    {
        id: 'instance_type',
        header: 'Instance type',
        cell: e => e.server?.instance_type ? <span className="mono">{e.server.instance_type}</span> : <span className="vd-quiet">—</span>,
        sortingComparator: (a, b) => {
            const valueA = a.server?.instance_type || '';
            const valueB = b.server?.instance_type || '';
            return valueA.localeCompare(valueB);
        }
    },
    {
        id: 'os',
        cardHidden: true,
        // these step aside before Cost scrolls out of a narrow table
        hideBelow: 1180,
        header: 'Operating system',
        cell: e => Utils.getOsTitle(e.software_stack?.base_os),
        sortingComparator: (a, b) => {
            const valueA = a.software_stack?.base_os || '';
            const valueB = b.software_stack?.base_os || '';
            return valueA.localeCompare(valueB);
        }
    },
    {
        id: 'project_title',
        cardHidden: true,
        hideBelow: 1040,
        header: 'Project',
        cell: e => e.project?.title,
        sortingComparator: (a, b) => {
            const valueA = a.project?.title || '';
            const valueB = b.project?.title || '';
            return valueA.localeCompare(valueB);
        }
    },
    {
        id: 'tenancy',
        cardHidden: true,
        header: 'Tenancy',
        // the same on almost every desktop, so off until someone wants it
        hiddenByDefault: true,
        cell: e => Utils.getFormattedTenancy(e.software_stack?.launch_tenancy),
        sortingComparator: (a, b) => {
            const valueA = a.software_stack?.launch_tenancy || '';
            const valueB = b.software_stack?.launch_tenancy || '';
            return valueA.localeCompare(valueB);
        }
    },
    {
        id: 'created_on',
        cardHidden: true,
        // steps aside before the pinned Cost column covers it
        hideBelow: 760,
        header: 'Created',
        cell: e => <span className="mono">{clusterDateTime(e.created_on)}</span>,
        sortingComparator: (a, b) => {
            const dateA = a.created_on ? new Date(a.created_on).getTime() : 0;
            const dateB = b.created_on ? new Date(b.created_on).getTime() : 0;
            return dateA - dateB;
        }
    },
    {
        id: 'updated_on',
        cardHidden: true,
        hiddenByDefault: true,
        header: 'Updated',
        cell: e => e.updated_on ? <span className="mono">{clusterDateTime(e.updated_on)}</span> : <span className="vd-quiet">—</span>,
        sortingComparator: (a, b) => {
            const dateA = a.updated_on ? new Date(a.updated_on).getTime() : 0;
            const dateB = b.updated_on ? new Date(b.updated_on).getTime() : 0;
            return dateA - dateB;
        }
    }
]

class VirtualDesktopSessions extends Component<VirtualDesktopSessionsProps, VirtualDesktopSessionsState> {

    listing: RefObject<IdeaListView | null>
    deleteSessionsConfirmModal: RefObject<IdeaConfirm | null>
    stopSessionsConfirmModal: RefObject<IdeaConfirm | null>
    resumeSessionsConfirmModal: RefObject<IdeaConfirm | null>
    sessionHealthModal: RefObject<IdeaView | null>
    createSoftwareStackForm: RefObject<IdeaForm | null>
    createSessionForm: RefObject<VirtualDesktopCreateSessionForm | null>
    cleanupExemptionForm: RefObject<IdeaForm | null>
    moveProjectForm: RefObject<IdeaForm | null>
    clearCleanupExemptionConfirmModal: RefObject<IdeaConfirm | null>
    virtualDesktopSettings: any

    constructor(props: VirtualDesktopSessionsProps) {
        super(props);
        this.listing = React.createRef()
        this.deleteSessionsConfirmModal = React.createRef()
        this.stopSessionsConfirmModal = React.createRef()
        this.resumeSessionsConfirmModal = React.createRef()
        this.sessionHealthModal = React.createRef()
        this.createSoftwareStackForm = React.createRef()
        this.createSessionForm = React.createRef()
        this.cleanupExemptionForm = React.createRef()
        this.moveProjectForm = React.createRef()
        this.clearCleanupExemptionConfirmModal = React.createRef()
        this.virtualDesktopSettings = undefined

        this.state = {
            showCreateSoftwareStackFromSessionForm: false,
            sessionForSoftwareStack: undefined,
            sessionSelected: false,
            forceStop: false,
            projectChoices: [],
            forceTerminate: false,
            sessionHealth: {},
            showCreateSessionForm: false,
            showCleanupExemptionForm: false,
            showMoveProjectForm: false
        }
    }

    componentDidMount() {
        this.getProjectsClient().listProjects({}).then(result => {
            let projectChoices: SocaUserInputChoice[] = []
            result.listing?.forEach(project => {
                projectChoices.push({
                    title: project.title,
                    value: project.project_id,
                    description: project.description
                })
            })
            this.setState({
                projectChoices: projectChoices
            }, () => {
                this.getCreateSoftwareStackForm()?.getFormField('projects')?.setOptions({
                    listing: this.state.projectChoices
                })
            })
        })

        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            this.virtualDesktopSettings = settings
        })
    }

    componentDidUpdate(prevProps: VirtualDesktopSessionsProps) {
        if (prevProps.searchParams?.toString() !== this.props.searchParams?.toString()) {
            this.listing.current?.fetchRecords()
        }
    }

    // the URL filters come first so a search typed on this page replaces the URL's free text
    getFilters(): SocaFilter[] {
        return [...urlFilters(this.props.searchParams), ...(this.getListing()?.getFilters() ?? [])]
    }

    buildUrlFilterNotice() {
        const filters = urlFilters(this.props.searchParams)
        if (!filters.length) {
            return null
        }
        const describe = (filter: SocaFilter) => filter.key === '$all'
            ? `search ${filter.value}`
            : `${filter.key!.replace('_', ' ')} ${(filter.value as string[]).map(value => filter.key === 'state' ? desktopStateLabel(value as VirtualDesktopSessionState) : value).filter((value, index, all) => all.indexOf(value) === index).join(' or ')}`
        return <Alert type="info" action={<Button onClick={() => this.props.setSearchParams(new URLSearchParams())}>Clear filter</Button>}>
            Filtered by {filters.map(describe).join(', ')}.
        </Alert>
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    canCreateSoftwareStack(): boolean {
        return this.getSelectedSessions().length === 1
    }

    isSelected(): boolean {
        return this.state.sessionSelected
    }

    getVirtualDCVClient(): VirtualDesktopDCVClient {
        return AppContext.get().client().virtualDesktopDCV()
    }

    getVirtualDesktopAdminClient(): VirtualDesktopAdminClient {
        return AppContext.get().client().virtualDesktopAdmin()
    }

    getSelectedSessions(): VirtualDesktopSession[] {
        if (this.getListing() == null) {
            return []
        }
        return this.getListing().getSelectedItems()
    }

    getTerminateSessionsConfirmModal(): IdeaConfirm {
        return this.deleteSessionsConfirmModal.current!
    }

    getResumeSessionsConfirmModal(): IdeaConfirm {
        return this.resumeSessionsConfirmModal.current!
    }

    getStopSessionsConfirmModal(): IdeaConfirm {
        return this.stopSessionsConfirmModal.current!
    }

    getSessionHealthModal(): IdeaView {
        return this.sessionHealthModal.current!
    }

    hideCreateSoftwareStackForm() {
        this.setState({
            sessionForSoftwareStack: undefined,
            showCreateSoftwareStackFromSessionForm: false
        })
    }

    showCreateSoftwareStackForm = (session: VirtualDesktopSession) => {
        this.setState({
            sessionForSoftwareStack: session,
            showCreateSoftwareStackFromSessionForm: true
        }, () => {
            this.getCreateSoftwareStackForm().showModal()
        })
    }

    buildCreateSoftwareStackFromSessionForm() {
        const sessionBaseOs = this.state.sessionForSoftwareStack?.base_os ?? this.state.sessionForSoftwareStack?.software_stack?.base_os;
        const sunsetSession = isSunsetBaseOs(sessionBaseOs);
        return (
            <IdeaForm
                ref={this.createSoftwareStackForm}
                name={"create-software-stack"}
                modal={true}
                title={"Create a software stack from " + this.state.sessionForSoftwareStack?.name}
                modalSize={"medium"}
                primaryCtaTitle={"Create stack"}
                onCancel={() => {
                    this.hideCreateSoftwareStackForm()
                }}
                onSubmit={() => {
                    this.getCreateSoftwareStackForm().clearError()
                    if (!this.getCreateSoftwareStackForm().validate()) {
                        return
                    }
                    const values = this.getCreateSoftwareStackForm().getValues()
                    if (sunsetSession && !Utils.asBoolean(values.allow_sunset_os, false)) {
                        this.getCreateSoftwareStackForm().setError(
                            'INVALID_PARAMS',
                            `${Utils.getOsTitle(sessionBaseOs)} is being retired. Choose ${sunsetReplacementTitle(sessionBaseOs)}, or turn on "Allow new desktops on this older system" to create this stack.`
                        )
                        return
                    }

                    let projectValues: any[] = [];
                    values.projects.forEach((project: string) => {
                        projectValues.push({project_id: project});
                    });
                    this.getVirtualDesktopAdminClient().createSoftwareStackFromSession({
                        session: this.state.sessionForSoftwareStack,
                        new_software_stack: {
                            name: values.name,
                            description: values.description,
                            min_storage:
                                {
                                    value: values.root_storage_size,
                                    unit: 'gb'
                                },
                            projects: projectValues,
                            ...(sunsetSession ? {allow_sunset_os: Utils.asBoolean(values.allow_sunset_os, false)} : {})
                        }
                    }).then(() => {
                        this.hideCreateSoftwareStackForm()
                    }).catch(error => {
                        this.getCreateSoftwareStackForm().setError(error.errorCode, error.message)
                    })
                }}
                params={[
                    {
                        name: 'name',
                        title: 'Name',
                        description: 'What people see when they pick a stack',
                        data_type: 'str',
                        param_type: 'text',
                        validate: {
                            required: true
                        }
                    },
                    {
                        name: 'description',
                        title: 'Description',
                        description: 'One line users see when they pick it',
                        data_type: 'str',
                        param_type: 'text',
                        validate: {
                            required: true
                        }
                    },
                    ...(sunsetSession ? [{
                        name: 'allow_sunset_os',
                        title: 'Allow new desktops on this older system',
                        description: `${Utils.getOsTitle(sessionBaseOs)} is being retired in favor of ${sunsetReplacementTitle(sessionBaseOs)}; turn this on only if new desktops still need to launch from this stack.`,
                        data_type: 'bool',
                        param_type: 'confirm' as const,
                        default: false
                    }] : []),
                    {
                        name: 'root_storage_size',
                        title: 'Storage (GiB)',
                        description: 'At least the stack\'s minimum',
                        data_type: 'int',
                        param_type: 'text',
                        default: Math.max(10, this.state.sessionForSoftwareStack?.software_stack?.min_storage?.value!),
                        validate: {
                            min: Math.max(10, this.state.sessionForSoftwareStack?.software_stack?.min_storage?.value!),
                            required: true
                        }
                    },
                    {
                        name: 'projects',
                        title: 'Projects',
                        description: 'Projects that can launch this stack',
                        data_type: 'str',
                        param_type: 'select',
                        multiple: true,
                        default: [this.state.sessionForSoftwareStack?.project?.project_id],
                        choices: this.state.projectChoices,
                        validate: {
                            required: true
                        }
                    }
                ]}
            />
        )
    }

    onConnect = (session: VirtualDesktopSession) => {
        getConnectionInfo(this.getVirtualDesktopAdminClient(), {
            idea_session_id: session.idea_session_id,
            idea_session_owner: session.owner,
            username: session.software_stack?.base_os?.includes('windows') ? 'administrator' : undefined
        }).then(info => {
            if (!openInNewTab(info)) {
                this.setFlashMessage(POPUP_BLOCKED_MESSAGE, 'error')
            }
        }).catch(error => {
            this.setFlashMessage(`Could not connect to ${session.name}: ${error?.message ?? 'Try again.'}`, 'error')
        })
    }

    costOf = (session: VirtualDesktopSession) => this.state.costs?.get(session.owner ?? '')

    rateOf = (session: VirtualDesktopSession) => RUNNING_STATES.includes(session.state ?? '') ? this.costOf(session)?.rates.get(rateKey(session.server?.instance_type, session.base_os)) ?? -1 : -1

    // Cost is the last column, pinned at the table's right edge when the table scrolls (PRODUCT.md: cost is always in view)
    costColumn = (header: string): TableProps.ColumnDefinition<VirtualDesktopSession> => ({
        id: 'cost',
        header,
        align: 'end' as const,
        nowrap: true,
        cell: (e: VirtualDesktopSession) => <DesktopCostCell session={e} costs={this.costOf(e)}/>,
        // by what it costs right now; stopped desktops last
        sortingComparator: (a: VirtualDesktopSession, b: VirtualDesktopSession) => this.rateOf(a) - this.rateOf(b)
    })

    baseColumns: TableProps.ColumnDefinition<VirtualDesktopSession>[] = VIRTUAL_DESKTOP_SESSIONS_TABLE_COLUMN_DEFINITIONS.flatMap(column => {
        if (column.id === 'state') return [{
            ...column,
            cell: (e: VirtualDesktopSession) => <>
                {column.cell(e)}
                {e.state === 'READY' && <PhoneOnly className="vd-card-note vd-card-note--action"><span className="vd-connect"><Button iconName="external" iconAlign="right" onClick={() => this.onConnect(e)}>Connect</Button><DesktopShellButton session={e}/></span></PhoneOnly>}
            </>
        }, {
            // the only action on a row sits beside its state; below 1180 it folds into the Name cell
            id: 'connect-session',
            header: 'Connect',
            hideBelow: 1180,
            // on a phone card the button rides under the state instead of an empty field on every stopped desktop
            cardHidden: true,
            cell: (e: VirtualDesktopSession) => <span className="vd-connect-col">{e.state === 'READY' && <><Link external onFollow={() => this.onConnect(e)}>Connect</Link><DesktopShellButton session={e} variant="inline-link"/></>}</span>
        }]
        if (column.id === 'name') return [{
            ...column,
            cell: (e: VirtualDesktopSession) => <>
                {column.cell(e)}
                {e.state === 'READY' && <PhoneHidden className="vd-connect-inline"><Link external onFollow={() => this.onConnect(e)}>Connect</Link><DesktopShellButton session={e} variant="inline-link"/></PhoneHidden>}
            </>
        }]
        return [column]
    })

    // rebuilt only when the cost head changes (once, when the costs arrive), so the table keeps its column identity
    private columnsFor?: {header: string, columns: TableProps.ColumnDefinition<VirtualDesktopSession>[]}

    get columnDefinitions(): TableProps.ColumnDefinition<VirtualDesktopSession>[] {
        const header = costHeader(this.state.costs?.values().next().value?.window)
        if (this.columnsFor?.header !== header) this.columnsFor = {header, columns: [...this.baseColumns, this.costColumn(header)]}
        return this.columnsFor.columns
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

    displayFlashResponseBanner(result: VirtualDesktopSessionBatchResponsePayload, success_message: string, error_message: string) {
        let items: FlashbarProps.MessageDefinition[] = []
        if (result.failed && result.failed.length > 0) {
            items.push({
                content: this.buildResponseBanner(result?.failed, error_message),
                type: 'error',
                dismissible: true,
            })
        }

        if (result.success && result.success.length > 0) {
            items.push({
                content: this.buildResponseBanner(result?.success, success_message),
                type: 'success',
                dismissible: true,
            })
        }

        this.props.onFlashbarChange({
            items: items
        })
    }

    buildResponseBanner(sessions: VirtualDesktopSession[], message_string: string) {
        return (
            <div>
                {
                    sessions.map((session, index) => {
                        if (session.failure_reason) {
                            return <p key={index}>{session.name ?? 'Desktop'} (Owner: {session.owner}) - {message_string}: {session.failure_reason}</p>
                        } else {
                            return <p key={index}>{session.name ?? 'Desktop'} (Owner: {session.owner}) - {message_string}</p>
                        }
                    })
                }
            </div>
        )
    }

    buildResumeSessionsConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.resumeSessionsConfirmModal}
                title={"Start desktops"}
                onConfirm={() => {
                    const toResume: VirtualDesktopSession[] = []
                    this.getSelectedSessions().forEach(session => toResume.push({
                        idea_session_id: session.idea_session_id,
                        dcv_session_id: session.dcv_session_id,
                        owner: session.owner
                    }))
                    this.getVirtualDesktopAdminClient().resumeSessions({
                        sessions: toResume
                    }).then((result) => {
                        this.setState({
                            sessionSelected: false
                        }, () => {
                            this.displayFlashResponseBanner(result, 'Request Submitted', 'Error')
                            this.getListing().fetchRecords()
                        })
                    }, error => {
                        this.setFlashMessage(error.message, 'error')
                    })
                }}
            >
                <p>Are you sure you want to resume below sessions:</p>
                {this.getSelectedSessions().map((session, index) => {
                    return <li key={index}>{session.name} (Owner: {session.owner})</li>
                })}
            </IdeaConfirm>
        )
    }

    buildDeleteSessionsConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.deleteSessionsConfirmModal}
                title={(this.state.forceTerminate) ? "Force terminate desktops" : "Terminate desktops"}
                onConfirm={() => {
                    const toDelete: VirtualDesktopSession[] = []
                    this.getSelectedSessions().forEach(session => toDelete.push({
                        idea_session_id: session.idea_session_id,
                        dcv_session_id: session.dcv_session_id,
                        owner: session.owner,
                        force: this.state.forceTerminate
                    }))
                    this.getVirtualDesktopAdminClient().deleteSessions({
                        sessions: toDelete
                    }).then((result) => {
                        this.setState({
                            sessionSelected: false
                        }, () => {
                            this.displayFlashResponseBanner(result, 'Request Submitted', 'Error')
                            this.getListing().fetchRecords()
                        })

                    }, error => {
                        this.setFlashMessage(error.message, 'error')
                    })
                }}
            >
                <p>Are you sure you want to terminate below sessions:</p>
                {this.getSelectedSessions().map((session, index) => {
                    return <li key={index}>{session.name} (Owner: {session.owner})</li>
                })}
            </IdeaConfirm>
        )
    }

    // sets or clears the admin cleanup exemption on every selected session
    setCleanupExemption(exempt: boolean, reason?: string) {
        const requests = this.getSelectedSessions().map(session => this.getVirtualDesktopAdminClient().setSessionCleanupExemption({
            idea_session_id: session.idea_session_id,
            owner: session.owner,
            exempt: exempt,
            reason: reason
        }))
        return Promise.all(requests).then(() => {
            this.setState({
                sessionSelected: false,
                showCleanupExemptionForm: false
            }, () => {
                this.setFlashMessage(exempt ? 'Session(s) exempted from the stopped desktop cleanup' : 'Cleanup exemption cleared', 'success')
                this.getListing().fetchRecords()
            })
        })
    }

    buildCleanupExemptionForm() {
        return (
            <IdeaForm
                ref={this.cleanupExemptionForm}
                name={"cleanup-exemption"}
                modal={true}
                title={"Exempt from stopped desktop cleanup"}
                modalSize={"medium"}
                primaryCtaTitle={"Exempt"}
                onCancel={() => {
                    this.setState({showCleanupExemptionForm: false})
                }}
                onSubmit={() => {
                    const form = this.cleanupExemptionForm.current!
                    form.clearError()
                    if (!form.validate()) {
                        return
                    }
                    this.setCleanupExemption(true, form.getValues().reason).catch(error => {
                        form.setError(error.errorCode, error.message)
                    })
                }}
                params={[
                    {
                        name: 'reason',
                        title: 'Reason',
                        description: 'Shown on the session. Defaults to your username.',
                        data_type: 'str',
                        param_type: 'text',
                        validate: {
                            required: false
                        }
                    }
                ]}
            />
        )
    }

    buildMoveProjectForm() {
        const session = this.getSelectedSessions()[0]
        return (
            <IdeaForm
                ref={this.moveProjectForm}
                name={"move-project"}
                modal={true}
                title={`Move ${session?.name ?? 'desktop'} to another project`}
                description={`Owner: ${session?.owner ?? ''}. The desktop must be stopped, and the owner must be a member of the project you choose.`}
                modalSize={"medium"}
                primaryCtaTitle={"Move"}
                onCancel={() => {
                    this.setState({showMoveProjectForm: false})
                }}
                onSubmit={() => {
                    const form = this.moveProjectForm.current!
                    form.clearError()
                    if (!form.validate() || session == null) {
                        return
                    }
                    const projectId = form.getValues().project_id
                    const title = this.state.projectChoices.find(choice => choice.value === projectId)?.title ?? projectId
                    return this.getVirtualDesktopAdminClient().moveSessionToProject({
                        session: {idea_session_id: session.idea_session_id, owner: session.owner, project: {project_id: projectId}}
                    }).then(() => {
                        this.setState({showMoveProjectForm: false, sessionSelected: false}, () => {
                            this.setFlashMessage(`Moved ${session.name} (Owner: ${session.owner}) to ${title}.`, 'success')
                            this.getListing().fetchRecords()
                        })
                    }).catch(error => {
                        // the controller answers each refusal in plain words: stop it first, not a member, ...
                        form.setError(error.errorCode, error.message)
                    })
                }}
                params={[
                    {
                        name: 'project_id',
                        title: 'Project',
                        description: 'The project the desktop and its costs belong to from now on',
                        data_type: 'str',
                        param_type: 'select',
                        choices: this.state.projectChoices.filter(choice => choice.value !== session?.project?.project_id),
                        validate: {
                            required: true
                        }
                    }
                ]}
            />
        )
    }

    buildClearCleanupExemptionConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.clearCleanupExemptionConfirmModal}
                title="Clear the cleanup exemption"
                onConfirm={() => {
                    this.setCleanupExemption(false).catch(error => {
                        this.setFlashMessage(error.message, 'error')
                    })
                }}
            >
                <p>The stopped desktop cleanup may terminate the below sessions again once they are stopped past the cutoff:</p>
                {this.getSelectedSessions().map((session, index) => {
                    return <li key={index}>{session.name} (Owner: {session.owner})</li>
                })}
            </IdeaConfirm>
        )
    }

    getCreateSoftwareStackForm(): IdeaForm {
        return this.createSoftwareStackForm.current!
    }

    buildSessionHealthModal() {
        return (
            <IdeaView
                ref={this.sessionHealthModal}
                title={'Session health'}
                acknowledgeVariant={"primary"}
                onAcknowledge={() =>
                    this.setState({
                        sessionHealth: {}
                    })
                }
            >
                {Utils.isEmpty(this.state.sessionHealth)
                    ? <Box>The broker has no record of this session.</Box>
                    : <JsonTree value={this.state.sessionHealth} ariaLabel="Session health"/>}
            </IdeaView>
        )
    }

    buildStopSessionsConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.stopSessionsConfirmModal}
                title={(this.state.forceStop) ? 'Force stop or hibernate desktops' : 'Stop or hibernate desktops'}
                onConfirm={() => {
                    const toStop: VirtualDesktopSession[] = []
                    this.getSelectedSessions().forEach(session => toStop.push({
                        idea_session_id: session.idea_session_id,
                        dcv_session_id: session.dcv_session_id,
                        owner: session.owner,
                        force: this.state.forceStop
                    }))
                    this.getVirtualDesktopAdminClient().stopSessions({
                        sessions: toStop
                    }).then((result) => {
                        this.setState({
                            sessionSelected: false
                        }, () => {
                            this.displayFlashResponseBanner(result, 'Request Submitted', 'Error')
                            this.getListing().fetchRecords()
                        })
                    }, error => {
                        this.setFlashMessage(error.message, 'error')
                    })
                }}
            >
                <p>Are you sure you want to stop/hibernate below sessions:</p>
                {this.getSelectedSessions().map((session, index) => {
                    return <li key={index}>{session.name} (Owner: {session.owner})</li>
                })}
            </IdeaConfirm>
        )
    }

    showCreateSessionForm() {
        this.setState({
            showCreateSessionForm: true
        }, () => {
            this.getCreateSessionForm().showModal()
        })
    }

    getCreateSessionForm(): VirtualDesktopCreateSessionForm {
        return this.createSessionForm.current!
    }

    hideCreateSessionForm() {
        this.setState({
            showCreateSessionForm: false
        })
    }

    buildCreateSessionForm() {
        return (
            <VirtualDesktopCreateSessionForm
                ref={this.createSessionForm}
                maxRootVolumeMemory={this.virtualDesktopSettings?.dcv_session.max_root_volume_memory}
                isAdminView={true}
                deniedInstanceTypes={this.virtualDesktopSettings?.dcv_session?.instance_types?.deny}
                projects={this.state.projectChoices.map(choice => ({
                    project_id: choice.value as string,
                    title: choice.title,
                    description: choice.description
                }))}
                onSubmit={(session_name, username, project_id, base_os, software_stack_id, session_type, instance_type, storage_size, hibernation_enabled, vpc_subnet_id, admin_custom_instance_type) => {
                    return this.getVirtualDesktopAdminClient().createSession({
                        session: {
                            name: session_name,
                            owner: username,
                            hibernation_enabled: hibernation_enabled,
                            software_stack: {
                                stack_id: software_stack_id,
                                base_os: base_os
                            },
                            server: {
                                instance_type: instance_type,
                                root_volume_size: {
                                    value: storage_size,
                                    unit: "gb"
                                },
                                subnet_id: vpc_subnet_id
                            },
                            project: {
                                project_id: project_id
                            },
                            type: session_type
                        },
                        admin_custom_instance_type: admin_custom_instance_type
                    }).then(_ => {
                        this.getCreateSessionForm().hideForm()
                        this.getListing().fetchRecords()
                        return Promise.resolve(true)
                    }).catch(error => {
                        this.getCreateSessionForm()?.setError(error.errorCode, error.message)
                        return Promise.resolve(false)
                    })
                }}
                onDismiss={() => {
                    this.hideCreateSessionForm()
                }}
            />
        )
    }


    buildListing() {
        return (
            <IdeaListView
                ref={this.listing}
                title="All desktops"
                stickyColumns={{last: 1}}
                showPreferences={true}
                preferencesKey={'user-sessions'}
                description="Every desktop on the cluster, for every owner. Owners see theirs under My desktops."
                selectionType="multi"
                enableExportToCsv={true}
                csvFilename={`idea_virtual_desktop_sessions_export_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').split('Z')[0]}.csv`}
                onExportAllRecords={async () => {
                    try {
                        // Show loading message
                        this.setFlashMessage('Preparing CSV export... This may take a moment for large datasets.', 'info');

                        // Get current filters and date range, with fallbacks
                        const filters = this.getFilters();
                        const dateRange = this.getListing()?.getDateRange();

                        // Fetch all records with current filters but limited by backend constraints
                        const result = await this.getVirtualDesktopAdminClient().listSessions({
                            filters: filters,
                            paginator: {
                                start: 0,
                                page_size: 10000 // Maximum allowed by Elasticsearch/OpenSearch
                            },
                            date_range: dateRange
                        });

                        const records = result.listing || [];

                        // Add a small delay to ensure the success message shows after the CSV download
                        setTimeout(() => {
                            const message = records.length === 10000
                                ? `Successfully exported ${records.length} records to CSV (maximum allowed per export).`
                                : `Successfully exported ${records.length} records to CSV.`;
                            this.setFlashMessage(message, 'success');
                        }, 500);

                        return records;
                    } catch (error) {
                        console.error('CSV Export error:', error);
                        const errorMessage = error instanceof Error ? error.message : String(error);
                        this.setFlashMessage(`Failed to export CSV: ${errorMessage}`, 'error');
                        throw error;
                    }
                }}
                primaryAction={{
                    id: 'create-session',
                    text: 'Launch desktop',
                    onClick: () => {
                        this.showCreateSessionForm()
                    }
                }}
                secondaryActionsDisabled={!this.isSelected()}
                secondaryActions={[
                    {
                        id: 'resume-session',
                        text: 'Resume Session(s)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.getResumeSessionsConfirmModal().show()
                        }
                    },
                    {
                        id: 'stop-session',
                        text: 'Stop/Hibernate Session(s)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.setState({
                                forceStop: false
                            }, () => {
                                this.getStopSessionsConfirmModal().show()
                            })
                        }
                    },
                    {
                        id: 'force-stop-session',
                        text: 'Force Stop/Hibernate Session(s)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.setState({
                                forceStop: true
                            }, () => {
                                this.getStopSessionsConfirmModal().show()
                            })
                        }
                    },
                    {
                        id: 'terminate-session',
                        text: 'Terminate Session(s)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.setState({
                                forceTerminate: false
                            }, () => {
                                this.getTerminateSessionsConfirmModal().show()
                            })
                        }
                    },
                    {
                        id: 'force-terminate-session',
                        text: 'Force Terminate Session(s)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.setState({
                                forceTerminate: true
                            }, () => {
                                this.getTerminateSessionsConfirmModal().show()
                            })
                        }
                    },
                    {
                        id: 'get-session-health',
                        text: 'Session(s) Health',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            let sessions: VirtualDesktopSession[] = [];
                            this.getSelectedSessions().forEach(session => {
                                sessions.push({
                                    idea_session_id: session.idea_session_id,
                                    dcv_session_id: session.dcv_session_id
                                })
                            })

                            this.getVirtualDCVClient().describeSessions({
                                sessions: sessions
                            }).then(response => {
                                    this.setState({
                                        sessionHealth: response.response?.sessions ?? {}
                                    }, () => {
                                        this.getSessionHealthModal().show()
                                    })
                                }
                            ).catch(error => {
                                this.setFlashMessage(`Session health could not be loaded: ${error?.message ?? 'try again'}`, 'error')
                            })
                        }
                    },
                    {
                        id: "create-software-stack",
                        text: "Create software stack from session",
                        disabled: !this.canCreateSoftwareStack(),
                        disabledReason: 'Select exactly 1 session to enable this Action',
                        onClick: () => {
                            // we know that there is exactly 1 session
                            this.getSelectedSessions().forEach((session) => {
                                this.showCreateSoftwareStackForm(session)
                            })
                        }
                    },
                    {
                        id: 'move-to-project',
                        text: 'Move to another project',
                        disabled: this.getSelectedSessions().length !== 1 || this.getSelectedSessions()[0]?.state !== 'STOPPED',
                        disabledReason: 'Select one stopped desktop',
                        onClick: () => {
                            this.setState({
                                showMoveProjectForm: true
                            }, () => {
                                this.moveProjectForm.current?.showModal()
                            })
                        }
                    },
                    {
                        id: 'exempt-from-cleanup',
                        text: 'Exempt from cleanup',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.setState({
                                showCleanupExemptionForm: true
                            }, () => {
                                this.cleanupExemptionForm.current?.showModal()
                            })
                        }
                    },
                    {
                        id: 'clear-cleanup-exemption',
                        text: 'Clear cleanup exemption',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.clearCleanupExemptionConfirmModal.current?.show()
                        }
                    }
                ]}
                showPaginator={true}
                onRefresh={() => {
                    this.setState(state => ({
                        sessionSelected: false,
                        summaryKey: (state.summaryKey ?? 0) + 1
                    }), () => {
                        this.getListing().fetchRecords()
                    })
                }}
                // no default range: a desktop left running for months is still here to manage
                showDateRange={true}
                onDateRange={(dateRange) => {
                    return {
                        key: 'updated_on',
                        start: dateRange.start,
                        end: dateRange.end
                    }
                }}
                showFilters={true}
                filterType="select"
                selectFilters={[
                    {
                        name: '$all',
                    },
                    {
                        name: 'state',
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
                                title: 'Stopped',
                                value: 'STOPPED'
                            },
                            {
                                title: 'Stopping',
                                value: 'STOPPING'
                            },
                            {
                                title: 'Setting up: initializing',
                                value: 'INITIALIZING'
                            },
                            {
                                title: 'Setting up: creating',
                                value: 'CREATING'
                            },
                            {
                                title: 'Starting',
                                value: 'RESUMING'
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
                        name: 'base_os',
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
                                title: 'Red Hat Enterprise Linux 8',
                                value: 'rhel8'
                            },
                            {
                                title: 'Red Hat Enterprise Linux 9',
                                value: 'rhel9'
                            },
                            {
                                title: 'Red Hat Enterprise Linux 10',
                                value: 'rhel10'
                            },
                            {
                                title: 'Rocky Linux 8',
                                value: 'rocky8'
                            },
                            {
                                title: 'Rocky Linux 9',
                                value: 'rocky9'
                            },
                            {
                                title: 'Rocky Linux 10',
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
                serverSort={{columns: {created_on: 'created_on'}, defaultColumn: 'created_on', defaultDescending: true}}
                onFilter={(filters) => {
                    return filters
                }}
                onSelectionChange={(event) => {
                    this.setState({
                        sessionSelected: event.detail.selectedItems.length > 0
                    })
                }}
                onFetchRecords={() => {
                    const sortBy = this.getListing().getSortBy()
                    return this.getVirtualDesktopAdminClient()
                        .listSessions({
                            filters: this.getFilters(),
                            paginator: this.getListing().getPaginator(),
                            sort_by: sortBy,
                            date_range: this.getListing().getDateRange()
                        }).then(result => {
                            // newest first by default: within the page, failed and in-between desktops lead
                            if (!sortBy || sortBy.order !== 'asc') result.listing = byState(result.listing ?? [])
                            this.setState({listLoaded: true})
                            ownerCosts(result.listing ?? []).then(costs => this.setState({costs}))
                            return result
                        })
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
                        text: 'Virtual desktops',
                        href: '#/virtual-desktop/sessions'
                    },
                    {
                        text: 'Sessions',
                        href: ''
                    }
                ]}
                content={
                    <div>
                        {this.buildResumeSessionsConfirmModal()}
                        {this.buildDeleteSessionsConfirmModal()}
                        {this.buildStopSessionsConfirmModal()}
                        {this.buildUrlFilterNotice()}
                        {/* the summary's line is held while the first page loads, so the table does not jump down under it */}
                        {this.state.listLoaded ? <SessionStateSummary reloadKey={this.state.summaryKey}/> : <SummaryReserve/>}
                        {this.buildListing()}
                        {this.buildSessionHealthModal()}
                        {this.state.showCreateSoftwareStackFromSessionForm && this.buildCreateSoftwareStackFromSessionForm()}
                        {this.state.showCreateSessionForm && this.buildCreateSessionForm()}
                        {this.buildClearCleanupExemptionConfirmModal()}
                        {this.state.showCleanupExemptionForm && this.buildCleanupExemptionForm()}
                        {this.state.showMoveProjectForm && this.buildMoveProjectForm()}
                    </div>
                }/>
        )
    }
}

export default withRouter(VirtualDesktopSessions)
