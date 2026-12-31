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

import {Alert, Box, Button, SegmentedControl, SpaceBetween, Spinner} from "../../ui";
import {AppContext} from "../../common";
import {
    Project,
    VirtualDesktopSession, VirtualDesktopSessionPermission, VirtualDesktopSessionScreenshot,
    VirtualDesktopSoftwareStack
} from '../../client/data-model'
import {ProjectsClient, VirtualDesktopClient} from '../../client'
import Utils from "../../common/utils";
import IdeaConfirm from "../../components/modals";
import {IdeaAppNavigationProps, withRouter} from "../../navigation/navigation-utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import VirtualDesktopScheduleModal from "./components/virtual-desktop-schedule-modal";
import VirtualDesktopSessionCard from "./components/virtual-desktop-session-card";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {DcvClientHelpModal} from "./components/dcv-client-help-modal";
import UpdateSessionPermissionModal from "./forms/virtual-desktop-update-session-permissions-form";
import VirtualDesktopCreateSessionForm, {LaunchPreset} from "./forms/virtual-desktop-create-session-form";
import VirtualDesktopResizeForm from "./forms/virtual-desktop-resize-form";
import VirtualDesktopUtilsClient from "../../client/virtual-desktop-utils-client";
import {RUNNING_STATES} from "./components/virtual-desktop-session-status-indicator";
import {DesktopCosts, desktopRate, desktopSpend, formatMoney, rateKey, readDesktopCosts, sizeOf, unreadCosts, windowLabel, withListRates} from "./desktop-costs";
import "./desktops.css";
import {downloadDcvFile, getConnectionInfo, openInNewTab, POPUP_BLOCKED_MESSAGE} from "./desktop-connection";


const OS_FILTER_LINUX_ID = 'linux'
const OS_FILTER_WINDOWS_ID = 'windows'
const OS_FILTER_ALL_ID = '$all'

/** The row a list filter shows. The listing can hold rows from another filter: see mergeSessions. */
export function matchesOsFilter(session: VirtualDesktopSession, osFilter: string): boolean {
    if (osFilter === OS_FILTER_ALL_ID) {
        return true
    }
    const isWindows = (session.base_os ?? session.software_stack?.base_os ?? '').includes('windows')
    return osFilter === OS_FILTER_WINDOWS_ID ? isWindows : !isWindows
}

export interface MyVirtualDesktopSessionsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps, IdeaAppNavigationProps {

}

export interface MyVirtualDesktopConfirmModalActionProps {
    actionTitle: string
    onConfirm: () => void
    actionText: string | React.ReactNode
    onCancel: () => void
}

interface ScreenShotState {
    data: string
    // when it was taken, epoch ms
    time: number
}

export interface MyVirtualDesktopSessionsState {
    selectedItems: any[]
    directoryServiceProvider: string
    sessions: Map<string, VirtualDesktopSession>
    loading: boolean
    screenshots: { [k: string]: ScreenShotState }
    // desktops whose last preview request came back with nothing, by remote session id
    previewFailed: { [k: string]: boolean | string }
    selectedSession: VirtualDesktopSession | undefined
    costs?: DesktopCosts
    selectedSessionListing: unknown[]
    selectedSessionCurrent?: unknown
    selectedSessionDenied: string[]
    osFilter: string,
    // the last listing request failed: the rows on screen, if any, are the last known state
    listError: boolean
    showDcvClientHelpModal: boolean
    showCreateSessionForm: boolean
    showUpdateSessionForm: boolean
    showUpdateSessionPermissionForm: boolean
    confirmAction: MyVirtualDesktopConfirmModalActionProps
    activeConnectionConfirmModalOnConfirm: () => void
    userProjects: Project[]
    userProjectsFailed: boolean
    softwareStacks: { [k: string]: VirtualDesktopSoftwareStack }
}

// the listing is read from the search index, which trails the session table by a few seconds
const INDEX_LAG_GRACE_MS = 2 * 60 * 1000

/**
 * The next table contents. A complete listing replaces the table, a partial one updates the rows it
 * names; in both, a local copy newer than the server's copy is kept. Because the listing trails the
 * session table, a complete listing keeps a session it does not list yet if that session changed
 * within the grace window (a desktop just created), and drops one the session table already
 * deleted even while the listing still returns it.
 */
const QUICK_REFRESH_MS = 5000
const FIRST_PREVIEW_WINDOW_MS = 60 * 1000
const CHANGING_STATES = new Set(['CREATING', 'PROVISIONING', 'INITIALIZING', 'RESUMING', 'STOPPING'])

/**
 * True while a desktop is changing state, or is ready without a first preview for up to a minute.
 * `readySince` remembers when each preview-less ready desktop was first seen.
 */
export function needsQuickRefresh(sessions: Map<string, VirtualDesktopSession>, screenshots: { [k: string]: unknown }, readySince: { [k: string]: number }, now: number = Date.now()): boolean {
    let quick = false
    sessions.forEach((session) => {
        const id = session.dcv_session_id
        if (CHANGING_STATES.has(session.state ?? '')) {
            quick = true
        } else if (session.state === 'READY' && id && screenshots[id] === undefined) {
            readySince[id] = readySince[id] ?? now
            quick = quick || now - readySince[id] < FIRST_PREVIEW_WINDOW_MS
        }
    })
    return quick
}

export function mergeSessions(current: Map<string, VirtualDesktopSession>, incoming: VirtualDesktopSession[], complete: boolean, now: number = Date.now()): Map<string, VirtualDesktopSession> {
    const next = new Map<string, VirtualDesktopSession>(complete ? [] : current.entries())
    incoming.forEach(session => {
        const id = session.idea_session_id!
        const local = current.get(id)
        const localIsNewer = local !== undefined && local.updated_on !== undefined && session.updated_on !== undefined && local.updated_on > session.updated_on
        if (complete && localIsNewer && local.state === 'DELETED') {
            return
        }
        next.set(id, localIsNewer ? local : session)
    })
    if (complete) {
        current.forEach((local, id) => {
            const changed = Date.parse(local.updated_on ?? local.created_on ?? '')
            const leaving = local.state === 'DELETING' || local.state === 'DELETED'
            if (!next.has(id) && !leaving && now - changed < INDEX_LAG_GRACE_MS) {
                next.set(id, local)
            }
        })
    }
    return next
}

/**
 * Why the controller holds a desktop for its project (sessions/virtual_desktop_session_utils.py
 * PROJECT_HOLD_MESSAGES). Only these are shown on a preview card; any other failure text is not.
 */
export const PROJECT_HOLD_MESSAGES: string[] = [
    "You are no longer a member of this desktop's project, so it cannot be started or connected to. Ask an administrator to move it to one of your projects or to add you back to the project. You can still delete it.",
    "This desktop's project is disabled, so it cannot be started or connected to. Ask an administrator to enable the project or to move the desktop to another of your projects. You can still delete it.",
    "The owner of this desktop is no longer a member of its project. Move it to one of the owner's projects, or add the owner back, before starting it.",
    "This desktop's project is disabled. Enable the project, or move the desktop to another of the owner's projects, before starting it.",
]

/** Screenshots taken before come first, least recently taken first; desktops never captured follow, oldest first. */
export function screenshotOrder(seen: {[dcvSessionId: string]: ScreenShotState}) {
    return (a: VirtualDesktopSessionScreenshot, b: VirtualDesktopSessionScreenshot): number => {
            if (a === undefined && b === undefined) {
                return 0
            }

            if (a === undefined || a.dcv_session_id === undefined) {
                return 1
            }

            if (b === undefined || b.dcv_session_id === undefined) {
                return -1
            }

            if (seen[a.dcv_session_id] === undefined && seen[b.dcv_session_id] === undefined) {
                return new Date(a.create_time ?? 0).getTime() - new Date(b.create_time ?? 0).getTime()
            }

            if (seen[a.dcv_session_id] === undefined) {
                return 1
            }

            if (seen[b.dcv_session_id] === undefined) {
                return -1
            }

            return seen[a.dcv_session_id].time - seen[b.dcv_session_id].time
        }
}

// one listing call returns at most a page; a person with more desktops than that still sees all of them
const LIST_PAGE_SIZE = 100
const LIST_MAX_PAGES = 50

/** Every desktop the listing has for this filter, page by page (the index pages with start + page_size). */
export async function listAllSessions(client: VirtualDesktopClient, osFilter: string): Promise<VirtualDesktopSession[]> {
    const listing: VirtualDesktopSession[] = []
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await client.listSessions({
            filters: [{key: 'base_os', value: osFilter}],
            paginator: {page_size: LIST_PAGE_SIZE, start: listing.length}
        })
        const batch = result?.listing ?? []
        listing.push(...batch)
        const total = result?.paginator?.total
        if (batch.length < LIST_PAGE_SIZE || (total !== undefined && listing.length >= total)) {
            break
        }
    }
    return listing
}

class MyVirtualDesktopSessions extends Component<MyVirtualDesktopSessionsProps, MyVirtualDesktopSessionsState> {

    createSessionForm: RefObject<VirtualDesktopCreateSessionForm | null>
    updateSessionForm: RefObject<VirtualDesktopResizeForm | null>
    updateSessionPermissionForm: RefObject<UpdateSessionPermissionModal | null>
    sessionActionConfirmModal: RefObject<IdeaConfirm | null>
    activeConnectionConfirmModal: RefObject<IdeaConfirm | null>
    scheduleModal: RefObject<VirtualDesktopScheduleModal | null>
    refreshInterval: any
    quickRefresh: any
    readySince: { [k: string]: number } = {}
    listRequest = 0
    virtualDesktopSettings: any
    componentMounted: boolean

    constructor(props: MyVirtualDesktopSessionsProps) {
        super(props);
        this.createSessionForm = React.createRef()
        this.updateSessionForm = React.createRef()
        this.updateSessionPermissionForm = React.createRef()
        this.sessionActionConfirmModal = React.createRef()
        this.activeConnectionConfirmModal = React.createRef()
        this.scheduleModal = React.createRef()
        this.componentMounted = true
        this.virtualDesktopSettings = undefined

        this.state = {
            selectedItems: [],
            directoryServiceProvider: '',
            sessions: new Map<string, VirtualDesktopSession>(),
            loading: true,
            screenshots: {},
            previewFailed: {},
            selectedSession: undefined,
            selectedSessionListing: [],
            selectedSessionCurrent: undefined,
            selectedSessionDenied: [],
            osFilter: OS_FILTER_ALL_ID,
            listError: false,
            showDcvClientHelpModal: false,
            showCreateSessionForm: false,
            showUpdateSessionForm: false,
            showUpdateSessionPermissionForm: false,
            softwareStacks: {},
            userProjects: [],
            userProjectsFailed: false,
            confirmAction: {
                actionTitle: '',
                actionText: '',
                onConfirm: () => {
                },
                onCancel: () => {
                }
            },
            activeConnectionConfirmModalOnConfirm: () => {
            }
        }
    }

    componentDidMount() {
        this.componentMounted = true

        AppContext.get().getClusterSettingsService().getDirectoryServiceSettings().then(settings => {
            this.setState({
                directoryServiceProvider: settings?.provider
            })
        })

        const settingsLoaded = AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            this.virtualDesktopSettings = settings
        })

        const projectsLoaded = this.loadUserProjects()
        // costs are extra on this page: no figure is shown when they don't load, never a zero
        AppContext.get().client().myCosts().getSummary({}).then(readDesktopCosts).catch(unreadCosts).then(costs => {
            if (this.componentMounted) this.setState({costs}, this.fillRates)
        })

        const refresh = () => {
            if (!this.componentMounted) {
                return Promise.resolve(true)
            }

            return this.fetchSessions().then(() => {
                this.dropStalePreviews()
                this.fetchSessionScreenshots().finally(() => this.scheduleQuickRefresh(refresh))
            })
        }

        const listed = refresh().then(() => this.setState({
            loading: false
        }))
        if (this.props.searchParams.has('launch')) {
            // Home's Launch desktop lands here with the panel open. The panel takes its limits, projects and the
            // suggested name when it opens, so those are read first. The parameter goes, so a reload does not reopen it.
            Promise.allSettled([settingsLoaded, projectsLoaded, listed]).then(() => {
                if (!this.componentMounted) return
                this.props.setSearchParams({}, {replace: true})
                this.showCreateSessionForm()
            })
        }
        this.refreshInterval = setInterval(refresh, 30000)
    }

    loadUserProjects(): Promise<void> {
        return this.getProjectsClient().getUserProjects({
            username: AppContext.get().auth().getUsername()
        }).then(result => {
            this.setState({
                userProjects: result.projects!,
                userProjectsFailed: false
            })
        }).catch(() => {
            this.setState({
                userProjectsFailed: true
            })
        })
    }

    componentWillUnmount() {
        this.componentMounted = false
        clearInterval(this.refreshInterval)
        clearTimeout(this.quickRefresh)
    }

    // A desktop that left READY gets a fresh preview when it comes back, never its old screen.
    dropStalePreviews() {
        const screenshots = this.state.screenshots
        let changed = false
        this.state.sessions.forEach((session) => {
            const id = session.dcv_session_id
            if (id && session.state !== 'READY' && screenshots[id] !== undefined) {
                delete screenshots[id]
                delete this.readySince[id]
                changed = true
            }
        })
        if (changed) {
            this.setState({screenshots})
        }
    }

    scheduleQuickRefresh(refresh: () => Promise<unknown>) {
        if (this.quickRefresh || !this.componentMounted || !needsQuickRefresh(this.state.sessions, this.state.screenshots, this.readySince)) {
            return
        }
        this.quickRefresh = setTimeout(() => {
            this.quickRefresh = undefined
            refresh().finally()
        }, QUICK_REFRESH_MS)
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    getVirtualDesktopUtilsClient(): VirtualDesktopUtilsClient {
        return AppContext.get().client().virtualDesktopUtils()
    }

    getVirtualDesktopClient(): VirtualDesktopClient {
        return AppContext.get().client().virtualDesktop()
    }

    getUpdateSessionForm(): VirtualDesktopResizeForm | null {
        return this.updateSessionForm.current
    }

    getCreateSessionForm(): VirtualDesktopCreateSessionForm {
        return this.createSessionForm.current!
    }

    getUpdateSessionPermissionForm(): UpdateSessionPermissionModal {
        return this.updateSessionPermissionForm.current!
    }

    getSessionActionConfirmModal(): IdeaConfirm {
        return this.sessionActionConfirmModal.current!
    }

    getActiveConnectionConfirmModal(): IdeaConfirm {
        return this.activeConnectionConfirmModal.current!
    }

    getScheduleModal(): VirtualDesktopScheduleModal {
        return this.scheduleModal.current!
    }

    // a desktop launched before its project's instance profile was provisioned runs under the
    // shared one, so its models aren't reachable; an unrecorded profile is not treated as a match.
    isProjectAiAccessPending = (session: VirtualDesktopSession): boolean => {
        const project = this.state.userProjects?.find((candidate) => candidate.project_id === session.project?.project_id)
        const projectInstanceProfileArn = project?.bedrock?.instance_profile_arn
        if (!project?.bedrock?.enabled || Utils.isEmpty(projectInstanceProfileArn)) {
            return false
        }
        return session.server?.instance_profile_arn !== projectInstanceProfileArn
    }

    fetchSessions(): Promise<boolean> {
        const request = ++this.listRequest
        return listAllSessions(this.getVirtualDesktopClient(), this.state.osFilter).then(listing => {
            // an answer for an older filter or an earlier poll must not replace a newer one
            if (request !== this.listRequest) {
                return false
            }
            this.setState({listError: false})
            const shown = this.setSessions(listing, true)
            this.fillRates()
            return shown
        }).catch(() => {
            if (request === this.listRequest) {
                this.setState({listError: true})
            }
            return false
        })
    }

    retryList = () => {
        this.setState({loading: true}, () => {
            this.fetchSessions().finally(() => this.setState({loading: false}))
        })
    }

    async fetchSessionScreenshots() {
        const sessions = this.state.sessions
        if (sessions.size === 0) {
            return
        }

        let screenshots: VirtualDesktopSessionScreenshot[] = []
        sessions.forEach((session) => {
            if (Utils.isEmpty(session.dcv_session_id) || session.dcv_session_id === undefined) {
                return true
            } else if (session.state !== 'READY') {
                // no screenshots required unless the session is ready.
                return true
            } else if (this.state.screenshots[session.dcv_session_id] !== undefined && Date.now() - this.state.screenshots[session.dcv_session_id].time < 5 * 60 * 1000) {
                // do not ask for screenshots if we already have a screenshot that is less than 5 minutes old
                return true
            }

            screenshots.push({
                idea_session_owner: AppContext.get().auth().getUsername(),
                idea_session_id: session.idea_session_id,
                dcv_session_id: session.dcv_session_id,
                create_time: session.created_on
            })
        })

        if (Utils.isEmpty(screenshots)) {
            // not calling the screenshots API when we know that there are no sessions that are active.
            return
        }

        screenshots = screenshots.sort(screenshotOrder(this.state.screenshots))

        const delay = async (interval: number) => {
            return new Promise((resolve) => {
                setTimeout(() => resolve(true), interval)
            })
        }

        const batchSize = 3
        const screenshotState = this.state.screenshots
        for (let i = 0; i < screenshots.length; i += batchSize) {
            if (!this.componentMounted) {
                // No need to go fetching for screenshots if the component is not mounted.
                continue
            }
            const batch = screenshots.slice(i, i + batchSize)
            // one failed batch must not cost the desktops in the next one their preview
            const result = await this.getVirtualDesktopClient().getSessionScreenshot({
                screenshots: batch
            }).catch(() => undefined)
            result?.success?.forEach((screenshot => {
                screenshotState[screenshot.dcv_session_id!] = {
                    data: screenshot.image_data!,
                    time: Date.now()
                }
            }))
            const previewFailed = {...this.state.previewFailed}
            batch.forEach(({dcv_session_id, idea_session_id}) => {
                if (result?.success?.some(screenshot => screenshot.dcv_session_id === dcv_session_id)) {
                    delete previewFailed[dcv_session_id!]
                } else {
                    // the controller answers a desktop it holds for its project by idea_session_id, with one of
                    // its hold messages; any other failure_reason can be the broker's own text, not shown on a card
                    const reason = result?.failed?.find(screenshot => screenshot.idea_session_id === idea_session_id)?.failure_reason
                    previewFailed[dcv_session_id!] = reason != null && PROJECT_HOLD_MESSAGES.includes(reason) ? reason : true
                }
            })
            this.setState({
                screenshots: screenshotState,
                previewFailed
            })
            if (i + batchSize < screenshots.length) {
                await delay(1000)
            }
        }
    }

    /**
     * `complete` means `sessions` is the server's whole listing: anything it no longer lists is gone
     * (terminated, or filtered out) and leaves the table. An action result is a partial update and
     * only replaces the sessions it names.
     */
    setSessions = (sessions: VirtualDesktopSession[] | undefined, complete: boolean = false): Promise<boolean> => {
        if (sessions === undefined) {
            return new Promise((resolve) => {
                resolve(true)
            })
        }
        return new Promise<boolean>((resolve) => {
            this.setState({
                sessions: mergeSessions(this.state.sessions, sessions, complete)
            }, () => {
                resolve(true)
            })
        })
    }

    setSession = (session: VirtualDesktopSession): Promise<boolean> => {
        return this.setSessions([session])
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

    buildSessionFailureMessage(session: VirtualDesktopSession, action: string): string {
        const name = Utils.isNotEmpty(session.name) ? `virtual desktop ${session.name}` : 'this desktop'
        if (Utils.isNotEmpty(session.failure_reason)) {
            return `Could not ${action} ${name}: ${session.failure_reason}`
        }
        return `Could not ${action} ${name}. No reason was returned, contact your administrator.`
    }

    // session actions answer with a successful envelope and report per-session failures in
    // result.failed. nothing reaches the user unless that list is read here.
    displayFailedSessions = (failed: VirtualDesktopSession[] | undefined, action: string) => {
        if (!failed || failed.length === 0) {
            return
        }
        this.setFlashMessage(
            <div>
                {failed.map((session, index) => <p key={index}>{this.buildSessionFailureMessage(session, action)}</p>)}
            </div>,
            'error'
        )
    }

    // IdeaException.message is optional, so fall back to a next step rather than an empty banner or a bare code.
    displayActionError = (error: any, action: string) => {
        const message = Utils.isNotEmpty(error?.message) ? error.message : 'Try again, or ask your administrator.'
        this.setFlashMessage(`Could not ${action} virtual desktop: ${message}`, 'error')
    }

    // Open connections are the one refusal a person can override: they confirm, and it is sent again
    // with force. Anything else is reported as it is, because force would skip the check that refused it.
    confirmOrReportFailed = (failed: VirtualDesktopSession[] | undefined, action: string, force: (session: VirtualDesktopSession) => Promise<{ success?: VirtualDesktopSession[], failed?: VirtualDesktopSession[] }>) => {
        const connected = (failed ?? []).filter(entry => (entry.connection_count ?? 0) > 0)
        this.displayFailedSessions((failed ?? []).filter(entry => !connected.includes(entry)), action)
        connected.forEach(entry => {
            this.setState({
                selectedSession: entry,
                activeConnectionConfirmModalOnConfirm: () => {
                    force(entry).then(result => {
                        this.displayFailedSessions(result.failed, action)
                        this.setSessions(result.success).finally()
                    }).catch(error => {
                        this.displayActionError(error, action)
                    })
                }
            }, () => {
                this.getActiveConnectionConfirmModal().show()
            })
        })
    }

    onDeleteSession = (session: VirtualDesktopSession): Promise<boolean> => {
        return new Promise((resolve) => {
            this.setState({
                selectedSession: session,
                confirmAction: {
                    actionTitle: "Terminate Virtual Desktop",
                    actionText: (
                        <SpaceBetween size="s">
                            <Box>Are you sure you want to terminate virtual desktop: {session.name}?</Box>
                            <Box>This will <strong>permanently delete</strong> the instance and its local data.</Box>
                            <Box><strong>Note:</strong> Shared storage filesystems will <strong>not</strong> be affected.</Box>
                        </SpaceBetween>
                    ),
                    onConfirm: () => {
                        this.getVirtualDesktopClient().deleteSessions({
                            sessions: [
                                {
                                    idea_session_id: this.state.selectedSession?.idea_session_id,
                                    dcv_session_id: this.state.selectedSession?.dcv_session_id
                                }
                            ]
                        }).then(result => {
                            this.confirmOrReportFailed(result.failed, 'terminate', (entry) => this.getVirtualDesktopClient().deleteSessions({
                                sessions: [{
                                    idea_session_id: entry.idea_session_id,
                                    dcv_session_id: entry.dcv_session_id,
                                    force: true
                                }]
                            }))
                            this.setSessions(result.success).finally()
                        }).catch(error => {
                            this.displayActionError(error, 'terminate')
                        })
                    },
                    onCancel: () => {
                        this.setState({
                            selectedSession: undefined
                        })
                    }
                }
            }, () => {
                this.getSessionActionConfirmModal().show()
                resolve(true)
            })
        })
    }

    onRebootSession = (session: VirtualDesktopSession): Promise<boolean> => {
        return new Promise<boolean>((resolve) => {
            this.setState({
                selectedSession: session,
                confirmAction: {
                    actionTitle: "Reboot Virtual Desktop",
                    actionText: "Are you sure you want to reboot virtual desktop: " + session.name + "?",
                    onConfirm: () => {
                        this.getVirtualDesktopClient().rebootSessions({
                            sessions: [
                                {
                                    idea_session_id: this.state.selectedSession?.idea_session_id,
                                    dcv_session_id: this.state.selectedSession?.dcv_session_id
                                }
                            ]
                        }).then(result => {
                            this.confirmOrReportFailed(result.failed, 'reboot', (entry) => this.getVirtualDesktopClient().rebootSessions({
                                sessions: [{
                                    idea_session_id: entry.idea_session_id,
                                    dcv_session_id: entry.dcv_session_id,
                                    force: true
                                }]
                            }))
                            this.setSessions(result.success).finally()
                        }).catch(error => {
                            this.displayActionError(error, 'reboot')
                        })
                    },
                    onCancel: () => {
                        this.setState({
                            selectedSession: undefined
                        })
                    }
                }
            }, () => {
                this.getSessionActionConfirmModal().show()
                resolve(true)
            })
        })
    }

    onStopSession = (session: VirtualDesktopSession): Promise<boolean> => {
        let actionTitle = "Stop Virtual Desktop"
        let actionText = "Are you sure you want to stop virtual desktop: " + session.name + "?"
        let isForceStop = session.state === 'STOPPING'

        if (isForceStop) {
            actionTitle = "Force Stop Virtual Desktop"
            actionText = "Are you sure you want to force stop virtual desktop: " + session.name + "? This will forcefully terminate the session."
        } else if (session.hibernation_enabled) {
            actionTitle = "Hibernate Virtual Desktop"
            actionText = "Are you sure you want to hibernate virtual desktop: " + session.name + "?"
        }

        return new Promise((resolve) => {
            this.setState({
                selectedSession: session,
                confirmAction: {
                    actionTitle: actionTitle,
                    actionText: actionText,
                    onConfirm: () => {
                        this.getVirtualDesktopClient().stopSessions({
                            sessions: [
                                {
                                    idea_session_id: this.state.selectedSession?.idea_session_id,
                                    dcv_session_id: this.state.selectedSession?.dcv_session_id,
                                    force: isForceStop
                                }
                            ]
                        }).then(result => {
                            this.confirmOrReportFailed(result.failed, 'stop', (entry) => this.getVirtualDesktopClient().stopSessions({
                                sessions: [{
                                    idea_session_id: entry.idea_session_id,
                                    dcv_session_id: entry.dcv_session_id,
                                    force: true
                                }]
                            }))
                            this.setSessions(result.success).finally()
                        }).catch(error => {
                            this.displayActionError(error, 'stop')
                        })
                    },
                    onCancel: () => {
                        this.setState({
                            selectedSession: undefined
                        })
                    }
                }
            }, () => {
                this.getSessionActionConfirmModal().show()
                resolve(true)
            })
        })
    }

    onStartSession = (session: VirtualDesktopSession): Promise<boolean> => {
        return this.getVirtualDesktopClient().resumeSessions({
            sessions: [{
                idea_session_id: session.idea_session_id,
                dcv_session_id: session.dcv_session_id
            }]
        }).then((result) => {
            this.displayFailedSessions(result.failed, 'start')
            return this.setSessions(result.success)
        }).catch(error => {
            this.displayActionError(error, 'start')
            return false
        })
    }

    onDownloadDcvSessionFile = (session: VirtualDesktopSession): Promise<boolean> => {
        if (session.recovering) {
            this.setFlashMessage('Restarting. Try again in a few minutes.', 'info')
            return Promise.resolve(false)
        }
        return getConnectionInfo(this.getVirtualDesktopClient(), {
            idea_session_id: session.idea_session_id,
            idea_session_owner: session.owner,
            dcv_session_id: session.dcv_session_id
        }).then(info => downloadDcvFile(info, `${session.name}`, session.dcv_session_id)
        ).then(() => true).catch(error => {
            this.displayActionError(error, 'download the DCV client file for')
            return false
        })
    }

    onLaunchSession = (session: VirtualDesktopSession): Promise<boolean> => {
        if (session.recovering) {
            this.setFlashMessage('Restarting. Try again in a few minutes.', 'info')
            return Promise.resolve(false)
        }
        return getConnectionInfo(this.getVirtualDesktopClient(), {
            idea_session_id: session.idea_session_id,
            idea_session_owner: session.owner,
            dcv_session_id: session.dcv_session_id
        }).then(info => {
            // the request above took long enough that the browser no longer counts this as the click
            if (!openInNewTab(info)) {
                this.setFlashMessage(POPUP_BLOCKED_MESSAGE, 'error')
                return false
            }
            return true
        }).catch(error => {
            this.displayActionError(error, 'connect to')
            return false
        })
    }

    onShareSession = (session: VirtualDesktopSession): Promise<boolean> => {
        this.setState({
            selectedSession: session
        }, () => {
            this.showUpdateSessionPermissionForm()
        })

        return Promise.resolve(true)
    }

    onShowSchedule = (session: VirtualDesktopSession): Promise<boolean> => {
        this.getScheduleModal().showSchedule(session)
        return Promise.resolve(true)
    }

    showUpdateSessionForm() {
        this.setState({
            showCreateSessionForm: false,
            showUpdateSessionForm: true,
        })
    }

    showCreateSessionForm(preset?: LaunchPreset) {
        const open = () => this.setState({
            showUpdateSessionForm: false,
            showCreateSessionForm: true
        }, () => {
            this.getCreateSessionForm().showModal(preset)
        })
        // the form is where the projects are needed, so a failed page load gets another try here
        if (this.state.userProjectsFailed) {
            this.loadUserProjects().finally(open)
        } else {
            open()
        }
    }


    showUpdateSessionPermissionForm() {
        this.setState({
            showUpdateSessionPermissionForm: true
        }, () => {
            this.getUpdateSessionPermissionForm()?.showModal()
        })
    }

    hideUpdateSessionPermissionForm() {
        this.setState({
            showUpdateSessionPermissionForm: false
        })
    }

    hideCreateSessionForm() {
        this.setState({
            showCreateSessionForm: false
        })
    }

    hideUpdateSessionForm() {
        this.setState({
            showUpdateSessionForm: false
        })
    }

    buildUpdateSessionForm() {
        const currentSession = this.state.selectedSession
        if (!currentSession) return null
        return (
            <VirtualDesktopResizeForm
                // the list stays usable beside the panel: another desktop starts the form over
                key={currentSession.idea_session_id}
                ref={this.updateSessionForm}
                session={currentSession}
                listing={this.state.selectedSessionListing}
                current={this.state.selectedSessionCurrent}
                denied={this.state.selectedSessionDenied}
                deniedInstanceTypes={this.virtualDesktopSettings?.dcv_session?.instance_types?.deny}
                costs={this.state.costs}
                onDismiss={() => this.hideUpdateSessionForm()}
                onOpenNewDesktop={(preset) => {
                    this.hideUpdateSessionForm()
                    this.showCreateSessionForm(preset)
                }}
                onSubmit={(sessionName, instanceType) => {
                    if (!currentSession.server) {
                        return Promise.resolve(false)
                    }
                    const session: VirtualDesktopSession = {
                        idea_session_id: currentSession.idea_session_id,
                        owner: currentSession.owner,
                        name: sessionName,
                        server: {
                            instance_id: currentSession.server.instance_id,
                            instance_type: instanceType
                        }
                    }
                    return this.getVirtualDesktopClient().updateSession({
                        session: session
                    }).then(result => {
                        this.hideUpdateSessionForm()
                        if (result.session) return this.setSession(result.session).then(() => true)
                        return true
                    }).catch(error => {
                        this.getUpdateSessionForm()?.setError(error?.errorCode, error?.message ?? 'Could not update virtual desktop.')
                        return false
                    })
                }}
            />
        )
    }

    buildUpdateSessionPermissionForm() {
        return (
            <UpdateSessionPermissionModal
                ref={this.updateSessionPermissionForm}
                modalSize={"large"}
                onCancel={() => {
                    this.hideUpdateSessionPermissionForm()
                }}
                onSubmit={(createdPermissions: VirtualDesktopSessionPermission[], updatedPermissions: VirtualDesktopSessionPermission[], deletedPermissions: VirtualDesktopSessionPermission[]) => {
                    return this.getVirtualDesktopClient().updateSessionPermissions({
                        create: createdPermissions,
                        update: updatedPermissions,
                        delete: deletedPermissions
                    }).then(_ => {
                        this.getUpdateSessionPermissionForm().hideModal()
                        this.setState({
                            showUpdateSessionPermissionForm: false
                        })
                        return Promise.resolve(true)
                    }).catch(error => {
                        // Extract specific failure reasons from the payload if available
                        let detailedMessage = error.message
                        if (error.payload && error.payload.permissions) {
                            const failureReasons = error.payload.permissions
                                .filter((permission: any) => permission.failure_reason)
                                .map((permission: any) => `${permission.failure_reason}`)

                            if (failureReasons.length > 0) {
                                detailedMessage = failureReasons.join('\n')
                            }
                        }

                        this.getUpdateSessionPermissionForm()?.setError(error.errorCode, detailedMessage)
                        return Promise.resolve(false)
                    })
                }}
                session={this.state.selectedSession!}/>
        )
    }

    buildCreateSessionForm() {
        return (
            <VirtualDesktopCreateSessionForm
                ref={this.createSessionForm}
                takenNames={[...this.state.sessions.values()].map(session => session.name ?? '')}
                maxRootVolumeMemory={this.virtualDesktopSettings?.dcv_session.max_root_volume_memory}
                projects={this.state.userProjects}
                projectsLoadFailed={this.state.userProjectsFailed}
                deniedInstanceTypes={this.virtualDesktopSettings?.dcv_session?.instance_types?.deny}
                costs={this.state.costs}
                onSubmit={(session_name, username, project_id, base_os, software_stack_id, session_type, instance_type, storage_size, hibernation_enabled, vpc_subnet_id, _admin_custom_instance_type, launch_id) => {
                    return this.getVirtualDesktopClient().createSession({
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
                        launch_id
                    }).then(result => {
                        this.getCreateSessionForm().hideForm()
                        this.setSession(result.session!).finally()
                        this.setFlashMessage(`${session_name} is being set up. This takes a few minutes, and you can leave this page.`, 'info')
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

    buildActiveConnectionConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.activeConnectionConfirmModal}
                title="This desktop is in use"
                onConfirm={this.state.activeConnectionConfirmModalOnConfirm}
                onCancel={() => {
                    this.setState({
                        selectedSession: undefined
                    })
                }}
            >
                {this.state.selectedSession?.connection_count === 1 ? 'There is 1 open connection.' : `There are ${this.state.selectedSession?.connection_count} open connections.`} Anyone connected will be disconnected. Continue?
            </IdeaConfirm>
        )
    }

    buildSessionActionConfirmModal() {
        return (
            <IdeaConfirm
                ref={this.sessionActionConfirmModal}
                title={this.state.confirmAction.actionTitle}
                onConfirm={this.state.confirmAction.onConfirm}
                onCancel={this.state.confirmAction.onCancel}
                dangerConfirm={this.state.confirmAction.actionTitle === "Terminate Virtual Desktop"}
            >
                {this.state.confirmAction.actionText}
            </IdeaConfirm>)
    }

    buildDcvClientHelpModal() {
        return (this.state.selectedSession &&
            <DcvClientHelpModal
                session={this.state.selectedSession}
                onDismiss={() => {
                    this.setState({
                        showDcvClientHelpModal: false,
                        selectedSession: undefined
                    })
                }}
                onDownloadDcvSessionFile={this.onDownloadDcvSessionFile}
                onLaunchSession={this.onLaunchSession}
                visible={this.state.showDcvClientHelpModal}
            />
        )
    }

    buildScheduleModal() {
        return <VirtualDesktopScheduleModal
            ref={this.scheduleModal}
            onScheduleChange={(session) => {
                return this.getVirtualDesktopClient().updateSession({
                    session: session
                }).then(response => {
                    return this.setSession(response.session!)
                }).catch(error => {
                    this.getScheduleModal().setErrorMessage(error.message)
                    return false
                })
            }}
        />
    }

    isActiveDirectory(): boolean {
        return this.state.directoryServiceProvider === 'activedirectory' || this.state.directoryServiceProvider === 'aws_managed_activedirectory'
    }

    /** Empty only means no desktops once the listing has answered, and only for the filter in use. */
    buildEmpty() {
        let message = 'No desktops yet'
        let action = <Button onClick={() => this.showCreateSessionForm()}>Launch desktop</Button>
        if (this.state.listError) {
            message = 'Your desktops could not be loaded. They are not affected.'
            action = <Button onClick={this.retryList}>Try again</Button>
        } else if (this.state.osFilter !== OS_FILTER_ALL_ID) {
            message = `No ${this.state.osFilter === OS_FILTER_WINDOWS_ID ? 'Windows' : 'Linux'} desktops.`
            action = <Button onClick={() => this.setState({osFilter: OS_FILTER_ALL_ID}, this.retryList)}>Show all desktops</Button>
        }
        return <Box textAlign="center" color="inherit" padding={{top: 'xxl', bottom: "s"}}>
            <SpaceBetween size="m">
                <Box variant="strong">{message}</Box>
                {action}
            </SpaceBetween>
        </Box>
    }

    buildListing() {

        const getSessions = (): VirtualDesktopSession[] => {
            let sessions: VirtualDesktopSession[] = []
            this.state.sessions.forEach((session) => {
                if (matchesOsFilter(session, this.state.osFilter)) {
                    sessions.push(session)
                }
            })
            sessions.sort((session_a, session_b) => {
                if (session_a.created_on === undefined && session_b.created_on === undefined) {
                    return 0
                }

                if (session_a.created_on === undefined) {
                    return -1
                }

                if (session_b.created_on === undefined) {
                    return 1
                }

                return session_a.created_on > session_b.created_on ? 1 : -1
            })
            return sessions
        }

        const sessions = getSessions()
        return <section aria-label="Your desktops">
            {/* the page header already says "My desktops" and the tabs say Owned, so this bar only carries actions */}
            <div className="vd-toolbar">
                <SegmentedControl
                    label="Operating system"
                    selectedId={this.state.osFilter}
                    onChange={({detail}) => {
                        this.setState({
                            osFilter: detail.selectedId
                        }, () => this.fetchSessions())
                    }}
                    options={[
                        {text: "All", id: OS_FILTER_ALL_ID},
                        {text: "Windows", id: OS_FILTER_WINDOWS_ID},
                        {text: "Linux", id: OS_FILTER_LINUX_ID}
                    ]}/>
                {/* refresh sits after the filter and before Launch at every width */}
                {this.state.loading && sessions.length > 0 && <Spinner ariaLabel="Refreshing your desktops"/>}
                <Button variant="normal" iconName="refresh" ariaLabel="Refresh desktops" onClick={this.retryList}/>
                {/* copper stays with the desktops while one can be connected to or started */}
                <Button variant={sessions.some(session => session.state === 'READY' || session.state === 'STOPPED') ? 'normal' : 'primary'} iconName="add-plus" ariaLabel="Launch desktop"
                    onClick={() => this.showCreateSessionForm()}>Launch<span className="vd-toolbar__long"> desktop</span></Button>
            </div>
            {sessions.length === 0
                ? (this.state.loading ? <Box textAlign="center" padding={{top: 'xxl'}}><Spinner size="large" ariaLabel="Loading your desktops"/></Box> : this.buildEmpty())
                : <ul className="vd-grid" aria-busy={this.state.loading || undefined}>
                    {sessions.map(session => <li key={session.idea_session_id}>
                        <VirtualDesktopSessionCard
                    isActiveDirectory={this.isActiveDirectory()}
                    virtualDesktopClient={this.getVirtualDesktopClient()}
                    session={session}
                    projectAiAccessPending={this.isProjectAiAccessPending(session)}
                    idleAutoStopDelayMax={this.virtualDesktopSettings?.dcv_session.idle_autostop_delay_max}
                    workingHours={this.virtualDesktopSettings?.dcv_session.working_hours}
                    onDeleteSession={this.onDeleteSession}
                    onStartSession={this.onStartSession}
                    onStopSession={this.onStopSession}
                    onRebootSession={this.onRebootSession}
                    onLaunchAgain={session => this.showCreateSessionForm({projectId: session.project?.project_id})}
                    onDownloadDcvSessionFile={this.onDownloadDcvSessionFile}
                    onLaunchSession={this.onLaunchSession}
                    onShowSchedule={this.onShowSchedule}
                    onUpdateSessionPermission={this.onShareSession}
                    onUpdateSession={(session) => {
                        return this.getVirtualDesktopUtilsClient().listAllowedInstanceTypesForSession({
                            session: session
                        }).then(result => new Promise<boolean>((resolve) => {
                            this.setState({
                                selectedSession: session,
                                selectedSessionListing: result.listing ?? [],
                                selectedSessionCurrent: result.current,
                                selectedSessionDenied: result.denied ?? []
                            }, () => {
                                this.showUpdateSessionForm()
                                resolve(true)
                            })
                        })).catch(error => {
                            this.displayActionError(error, 'update')
                            return false
                        })
                    }}
                    onConnectHelp={(session) => {
                        return new Promise<boolean>((resolve) => {
                            this.setState({
                                showDcvClientHelpModal: true,
                                selectedSession: session
                            }, () => {
                                resolve(true)
                            })
                        })
                    }}
                    screenshot={this.state.screenshots[session?.dcv_session_id!]?.data}
                    previewFailed={this.state.previewFailed[session?.dcv_session_id!]}
                    cost={this.cardCost(session)}
                />
                    </li>)}
                </ul>}
        </section>
    }

    // a size with no recorded rate takes its list price; asked again as new desktops appear
    fillRates = () => {
        const costs = this.state.costs
        if (!costs) return
        withListRates([[costs, [...this.state.sessions.values()].map(sizeOf)]]).then(([priced]) => {
            if (this.componentMounted && priced !== costs) this.setState(state => state.costs === costs ? {costs: priced} : null)
        }).catch(() => undefined)
    }

    // what this desktop costs, from My costs; undefined until the summary answers
    cardCost(session: VirtualDesktopSession) {
        const costs = this.state.costs
        if (!costs) return undefined
        const rate = desktopRate(costs, sizeOf(session))
        const spent = desktopSpend(session, costs, RUNNING_STATES.includes(session.state ?? ''))
        return {
            rate: rate !== undefined ? formatMoney(rate, costs.currency) : undefined,
            window: spent ? `${spent.estimate ? '\u2248 ' : spent.partial ? 'at least ' : ''}${formatMoney(spent.cost, costs.currency)}` : undefined,
            windowLabel: spent?.estimate ? 'so far' : windowLabel(costs.window),
            noPrice: !!costs.listed?.has(rateKey(session.server?.instance_type, session.base_os)) && rate === undefined,
            unread: costs.unread
        }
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
                contentType={"default"}
                content={
                    <div>
                        {this.state.listError && this.state.sessions.size > 0 &&
                            <Alert type="warning" action={<Button onClick={this.retryList}>Try again</Button>}>Could not refresh. Showing the last known state.</Alert>}
                        <div className="vd-launch-layout">
                            {this.buildListing()}
                            {this.state.showCreateSessionForm && this.buildCreateSessionForm()}
                            {this.state.showUpdateSessionForm && this.buildUpdateSessionForm()}
                        </div>
                        {this.state.showUpdateSessionPermissionForm && this.buildUpdateSessionPermissionForm()}
                        {this.buildSessionActionConfirmModal()}
                        {this.buildActiveConnectionConfirmModal()}
                        {this.buildDcvClientHelpModal()}
                        {this.buildScheduleModal()}
                    </div>
                }/>
        )
    }
}

export default withRouter(MyVirtualDesktopSessions)
