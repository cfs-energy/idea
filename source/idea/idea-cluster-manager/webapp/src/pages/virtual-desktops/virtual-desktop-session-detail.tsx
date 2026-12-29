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
import IdeaConfirm from "../../components/modals";
import {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {Alert, Button, ButtonDropdown, ColumnLayout, Container, Header, Link, Mono, SpaceBetween, StatusIndicator, Table, Tabs, formatMoney} from "../../ui";
import {clusterDateTime} from "./cluster-time";
import {DesktopSpend, desktopRate, desktopSpend, readRatesForOwners, sizeOf, windowLabel} from "./desktop-costs";
import {getConnectionInfo, openInNewTab, POPUP_BLOCKED_MESSAGE} from "./desktop-connection";
import "./desktops.css";
import IdeaAppLayout from "../../components/app-layout/app-layout";
import {KeyValue} from "../../components/key-value";
import {AppContext} from "../../common";
import {VirtualDesktopSession, VirtualDesktopSessionPermission} from "../../client/data-model";
import VirtualDesktopSessionStatusIndicator, {desktopStateLabel, hostReleased, RUNNING_STATES} from "./components/virtual-desktop-session-status-indicator";
import Utils from "../../common/utils";
import dot from "../../common/dot";
import {withRouter} from "../../navigation/navigation-utils";
import {DetailLoadState, DetailLoadStatus} from "./components/detail-load-state";
import {listAllSessionPermissions} from "../../common/paging";

export interface VirtualDesktopSessionDetailProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

interface VirtualDesktopSessionDetailState {
    session: VirtualDesktopSession,
    sessionPermissions: VirtualDesktopSessionPermission[],
    activeTabId: string
    workingHours: {
        start: string,
        end: string,
    }
    sessionHealth: Record<string, any> | null
    sessionHealthStatus: 'loading' | 'error' | 'not-found' | 'ready'
    showDecodedServerId: boolean
    loadStatus: DetailLoadStatus
    permissionsFailed: boolean
    // profile id -> title, for the Permissions tab; empty until read (or when it can't be), and ids show instead
    profileTitles: Record<string, string>
    cost?: {rate?: number, spend?: DesktopSpend, currency: string, window?: string, unread?: boolean}
    connectError?: string
    lifecycle?: Lifecycle
    actionResult?: {type: 'success' | 'error', text: string}
}

const DEFAULT_ACTIVE_TAB_ID = 'details'
// Server, Software stack and Project were short tabs of their own; their facts now sit under Details, and old links land there
const MERGED_TABS = ['server', 'software-stack', 'project']
type Lifecycle = 'start' | 'stop' | 'reboot' | 'terminate'
const VERB: Record<Lifecycle, string> = {start: 'Starting', stop: 'Stopping', reboot: 'Rebooting', terminate: 'Terminating'}

class VirtualDesktopSessionDetail extends Component<VirtualDesktopSessionDetailProps, VirtualDesktopSessionDetailState> {
    lifecycleConfirm: RefObject<IdeaConfirm | null>

    constructor(props: VirtualDesktopSessionDetailProps) {
        super(props);
        this.lifecycleConfirm = React.createRef()
        this.state = {
            session: {},
            sessionPermissions: [],
            profileTitles: {},
            activeTabId: DEFAULT_ACTIVE_TAB_ID,
            workingHours: {
                start: '',
                end: ''
            },
            sessionHealth: null,
            sessionHealthStatus: 'loading',
            showDecodedServerId: false,
            loadStatus: 'loading',
            permissionsFailed: false
        }
    }

    getIdeaSessionId(): string {
        return this.props.params.idea_session_id
    }

    getSessionOwner(): string {
        let owner = this.props.searchParams.get('owner')
        if (owner) {
            return owner
        }
        return AppContext.get().auth().getUsername()
    }

    componentDidMount() {
        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            const queryParams = new URLSearchParams(this.props.location.search)
            this.setState({
                workingHours: {
                    start: dot.pick('dcv_session.working_hours.start_up_time', settings),
                    end: dot.pick('dcv_session.working_hours.shut_down_time', settings),
                },
                activeTabId: MERGED_TABS.includes(queryParams.get('tab') ?? '') ? DEFAULT_ACTIVE_TAB_ID
                    : queryParams.get('tab') === 'session-health' ? 'health' : Utils.asString(queryParams.get('tab'), DEFAULT_ACTIVE_TAB_ID)
            })
        })

        this.loadSession()
    }

    loadSession = () => {
        this.setState({loadStatus: 'loading'})
        AppContext.get().client().virtualDesktopAdmin().getSessionInfo({
            session: {
                idea_session_id: this.getIdeaSessionId(),
                owner: this.getSessionOwner()
            }
        }).then(result => {
            this.setState({
                session: result.session!,
                loadStatus: 'ready'
            })
            this.loadCost(result.session!)

            // If the session is in READY state, fetch the session health information
            if (result.session?.state === 'READY' && result.session?.dcv_session_id) {
                this.fetchSessionHealth(result.session);
            }
        }).catch(() => {
            this.setState({loadStatus: 'error'})
        })

        listAllSessionPermissions(request => AppContext.get().client().virtualDesktopAdmin().listSessionPermissions(request), {
            idea_session_id: this.getIdeaSessionId()
        }).then((listing) => {
            this.setState({
                sessionPermissions: listing,
                permissionsFailed: false
            })
        }).catch(() => {
            this.setState({permissionsFailed: true})
        })
        AppContext.get().client().virtualDesktopUtils().listPermissionProfiles({paginator: {page_size: 1000}}).then(result => {
            this.setState({profileTitles: Object.fromEntries((result.listing ?? []).filter(profile => profile.profile_id && profile.title).map(profile => [profile.profile_id!, profile.title!]))})
        }).catch(() => undefined)
    }

    // what this desktop cost its owner, from the same per-session figures My costs shows
    loadCost = (session: VirtualDesktopSession) => {
        if (!session.owner) return
        readRatesForOwners([{owner: session.owner, ...sizeOf(session)}]).then(owners => {
            const costs = owners.get(session.owner!)!
            this.setState({cost: {
                rate: desktopRate(costs, sizeOf(session)),
                spend: desktopSpend(session, costs, RUNNING_STATES.includes(session.state ?? '')),
                currency: costs.currency, window: costs.window, unread: costs.unread
            }})
        }).catch(() => undefined)
    }

    onConnect = () => {
        const session = this.state.session
        this.setState({connectError: undefined})
        getConnectionInfo(AppContext.get().client().virtualDesktopAdmin(), {
            idea_session_id: session.idea_session_id,
            idea_session_owner: session.owner,
            username: session.software_stack?.base_os?.includes('windows') ? 'administrator' : undefined
        }).then(info => {
            if (!openInNewTab(info)) this.setState({connectError: POPUP_BLOCKED_MESSAGE})
        }).catch(error => this.setState({connectError: `Could not connect to ${session.name}: ${error?.message ?? 'Try again.'}`}))
    }

    // start, stop and terminate, as the list does them, for this one desktop
    runLifecycle = () => {
        const session = this.state.session
        const action = this.state.lifecycle
        const admin = AppContext.get().client().virtualDesktopAdmin()
        const target = {idea_session_id: session.idea_session_id, dcv_session_id: session.dcv_session_id, owner: session.owner}
        const request = action === 'start' ? admin.resumeSessions({sessions: [target]})
            : action === 'stop' ? admin.stopSessions({sessions: [target]})
            : action === 'reboot' ? admin.rebootSessions({sessions: [target]})
            : admin.deleteSessions({sessions: [target]})
        const verb = VERB[action!]
        request.then(result => {
            const failed = result.failed?.[0]
            this.setState({actionResult: failed
                ? {type: 'error', text: `Could not ${action} ${session.name}: ${failed.failure_reason ?? 'the request was refused.'}`}
                : {type: 'success', text: `${verb} ${session.name}.`}})
            this.loadSession()
        }).catch(error => this.setState({actionResult: {type: 'error', text: `Could not ${action} ${session.name}: ${error?.message ?? 'Try again.'}`}}))
    }

    confirmLifecycle = (lifecycle: Lifecycle) => {
        this.setState({lifecycle}, () => this.lifecycleConfirm.current?.show())
    }

    buildHeaderActions() {
        const state = this.state.session.state
        const items = [
            ...(state === 'READY' ? [{id: 'stop', text: this.state.session.hibernation_enabled ? 'Hibernate' : 'Stop'}] : []),
            ...(state === 'READY' || (state === 'ERROR' && !hostReleased(this.state.session)) ? [{id: 'reboot', text: 'Reboot'}] : []),
            {id: 'terminate', text: 'Terminate'}
        ]
        return <span className="vd-detail__actions">
            <ButtonDropdown items={items} onItemClick={event => this.confirmLifecycle(event.detail.id as Lifecycle)}>Actions</ButtonDropdown>
            {state === 'STOPPED' && <Button variant="primary" onClick={() => this.confirmLifecycle('start')}>Start</Button>}
            {state === 'READY' && <Button variant="primary" iconName="external" onClick={this.onConnect}>Connect</Button>}
            {/* on an administrator's own desktop: a shell opens for the owner only */}
            {this.state.session.idea_session_id && <DesktopShellButton session={this.state.session}/>}
        </span>
    }

    buildLifecycleConfirm() {
        const action = this.state.lifecycle
        const name = this.state.session.name
        const stopWord = this.state.session.hibernation_enabled ? 'Hibernate' : 'Stop'
        const word = action === 'start' ? 'Start' : action === 'stop' ? stopWord : action === 'reboot' ? 'Reboot' : 'Terminate'
        return <IdeaConfirm ref={this.lifecycleConfirm}
            title={`${word} ${name}`}
            confirmLabel={word}
            dangerConfirm={action === 'terminate'}
            onConfirm={this.runLifecycle}>
            {action === 'terminate'
                ? <p>{name} and its root volume are deleted for good. {this.state.session.owner} loses anything not saved to shared storage.</p>
                : action === 'stop'
                    ? <p>{this.state.session.owner} is disconnected. The desktop keeps its disk and can be started again.</p>
                    : action === 'reboot'
                        ? <p>The instance restarts on the same disk. {this.state.session.owner} is disconnected and loses anything not saved.</p>
                        : <p>The desktop starts on its last size; it bills by the hour while running.</p>}
        </IdeaConfirm>
    }

    // the id links to EC2 on its own; the Session Manager link is a separate sans link after it, not a mono parenthetical
    buildInstanceId() {
        const id = this.state.session.server?.instance_id
        if (!id) return <KeyValue title="Instance ID" value={id}/>
        const region = AppContext.get().auth().getAwsRegion()
        return <KeyValue title="Instance ID" value={id} type="react-node">
            <SpaceBetween direction="horizontal" size="s">
                <Link external href={Utils.getEc2InstanceUrl(region, id)}><span className="mono">{id}</span></Link>
                <Link external href={Utils.getSessionManagerConnectionUrl(region, id)}>Connect with SSM</Link>
            </SpaceBetween>
        </KeyValue>
    }

    buildSummary() {
        const session = this.state.session
        const cost = this.state.cost
        const running = RUNNING_STATES.includes(session.state ?? '')
        return <div className="vd-detail__summary">
            <VirtualDesktopSessionStatusIndicator state={session.state!} hibernation_enabled={session.hibernation_enabled!} recovering={session.recovering}/>
            <span>{session.owner}</span>
            {session.server?.instance_type && <Mono>{session.server.instance_type}</Mono>}
            {session.project?.title && <span>{session.project.title}</span>}
            {cost?.rate !== undefined && <span className="vd-detail__money"><Mono className="vd-detail__rate">{formatMoney(cost.rate, cost.currency)}/h</Mono>{running ? '' : <span className="vd-quiet"> when running</span>}</span>}
        </div>
    }

    /** What an operator checks first: how long it has been in this state, what it costs, and whether anyone is on it. */
    buildStrip() {
        const session = this.state.session
        const cost = this.state.cost
        const spend = cost?.spend
        const running = RUNNING_STATES.includes(session.state ?? '')
        const health = this.state.sessionHealth
        const connections = session.state !== 'READY' ? <span className="vd-quiet">Not running</span>
            : health ? <Mono>{Utils.asNumber(health.num_of_connections, 0)}</Mono>
            : this.state.sessionHealthStatus === 'loading' ? <span className="vd-quiet">Checking</span>
            : <span className="vd-quiet">No reading from the broker</span>
        return <dl className="vd-strip" aria-label="Summary">
            <div><dt>{desktopStateLabel(session.state)} since</dt><dd><Mono>{clusterDateTime(session.updated_on)}</Mono></dd></div>
            <div><dt>Rate</dt><dd>{cost?.rate !== undefined
                ? <><Mono className="vd-detail__rate">{formatMoney(cost.rate, cost.currency)}/h</Mono>{running ? '' : <span className="vd-quiet"> when running</span>}</>
                : <span className="vd-quiet">{cost ? 'No price for this size' : 'Checking'}</span>}</dd></div>
            <div><dt>Cost {spend?.estimate ? 'so far' : cost ? windowLabel(cost.window) : 'this month'}</dt><dd>{cost && spend
                ? <><Mono className="vd-detail__rate">{spend.estimate ? '\u2248 ' : ''}{formatMoney(spend.cost, cost.currency)}{spend.partial ? '+' : ''}</Mono> <span className="vd-quiet">over <Mono>{spend.hours < 1 ? '< 1' : Math.round(spend.hours)}</Mono> h</span></>
                : <span className="vd-quiet">{!cost ? 'Checking' : cost.unread ? 'Not available' : 'None recorded'}</span>}</dd></div>
            <div><dt>Connections</dt><dd>{connections}</dd></div>
        </dl>
    }

    fetchSessionHealth = (session: VirtualDesktopSession) => {
        this.setState({sessionHealthStatus: 'loading'})
        // Use VirtualDesktopDCVClient to fetch session health data
        AppContext.get().client().virtualDesktopDCV().describeSessions({
            sessions: [{
                idea_session_id: session.idea_session_id,
                dcv_session_id: session.dcv_session_id
            }]
        }).then(response => {
            const sessionsData = (response.response?.sessions ?? {}) as Record<string, any>;
            const sessionHealthData = session.dcv_session_id ? sessionsData[session.dcv_session_id] : undefined;
            this.setState({
                sessionHealth: sessionHealthData ?? null,
                sessionHealthStatus: sessionHealthData ? 'ready' : 'not-found'
            });
        }).catch(() => {
            this.setState({sessionHealthStatus: 'error'});
        });
    }

    // Helper function to base64 decode the server ID
    decodeServerID(serverID: string): string {
        try {
            // For browsers
            return atob(serverID);
        } catch (e) {
            console.error('Error decoding server ID:', e);
            return 'Failed to decode server ID';
        }
    }

    // Toggle between encoded and decoded server ID
    toggleServerIdDisplay = () => {
        this.setState(prevState => ({
            showDecodedServerId: !prevState.showDecodedServerId
        }));
    }

    buildPermissionTab() {
        if (this.state.permissionsFailed) {
            return <Alert type="error" action={<Button onClick={this.loadSession}>Try again</Button>}>Could not load who has access.</Alert>
        }
        if (Utils.isEmpty(this.state.sessionPermissions)) {
            return (
                <p className="vd-quiet">Not shared with anyone.</p>
            )
        } else {
            const profile = (permission: VirtualDesktopSessionPermission) => {
                const id = permission.permission_profile?.profile_id ?? ''
                return this.state.profileTitles[id] ?? id
            }
            return <Table variant="embedded" items={this.state.sessionPermissions} trackBy={permission => `${permission.actor_type}:${permission.actor_name}:${permission.permission_profile?.profile_id}:${permission.expiry_date}`}
                cardColumns={['actor', 'profile', 'expiry']}
                columnDefinitions={[
                    {id: 'actor', header: 'Shared with', isRowHeader: true, cell: permission => permission.actor_name ?? '—'},
                    {id: 'profile', header: 'Permission profile', cell: profile},
                    {id: 'expiry', header: 'Access ends', cell: permission => <span className="mono">{clusterDateTime(permission.expiry_date)}</span>}
                ]}/>
        }
    }

    buildSessionHealthStatus() {
        switch (this.state.sessionHealthStatus) {
            case 'error':
                return <Alert type="error" action={<Button onClick={() => this.fetchSessionHealth(this.state.session)}>Try again</Button>}>Session health could not be loaded.</Alert>
            case 'not-found':
                return <p>The broker has no record of this session.</p>
        }
        return <StatusIndicator type="loading">Loading session health</StatusIndicator>
    }

    render() {
        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                sideNavActivePath={"/virtual-desktop/sessions"}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {
                        text: 'IDEA',
                        href: '#/'
                    },
                    {
                        text: 'Virtual desktop',
                        href: '#/virtual-desktop/sessions'
                    },
                    {
                        text: 'Sessions',
                        href: '#/virtual-desktop/sessions'
                    },
                    {
                        text: this.state.session.name ?? 'Session',
                        href: ''
                    }
                ]}
                header={<Header variant={"h1"} description={this.state.loadStatus === 'ready' ? this.buildSummary() : undefined}
                    actions={this.state.loadStatus === 'ready' ? this.buildHeaderActions() : undefined}>
                    {this.state.session.name ?? 'Desktop'}</Header>}
                contentType={"default"}
                content={this.state.loadStatus !== 'ready'
                    ? <DetailLoadState status={this.state.loadStatus} loadingText="Loading this session" errorText="This session could not be loaded." onRetry={this.loadSession}/>
                    : <div className="vd-detail-body"><SpaceBetween size={"l"}>
                        {this.buildLifecycleConfirm()}
                        {this.state.actionResult && <Alert type={this.state.actionResult.type} dismissible onDismiss={() => this.setState({actionResult: undefined})}>{this.state.actionResult.text}</Alert>}
                        {this.state.connectError && <Alert type="error">{this.state.connectError}</Alert>}
                        {Utils.isNotEmpty(this.state.session.failure_reason) && <Alert type="error" header="This desktop failed"
                            action={this.state.session.state === 'ERROR' ? <SpaceBetween direction="horizontal" size="xs">
                                <Button onClick={() => this.confirmLifecycle('terminate')}>Terminate</Button>
                                {!hostReleased(this.state.session) && <Button variant="primary" onClick={() => this.confirmLifecycle('reboot')}>Reboot</Button>}
                            </SpaceBetween> : undefined}>
                            {this.state.session.failure_reason}{' '}
                            {this.state.session.state === 'ERROR' && <Link href="#/virtual-desktop/debug">See it in Diagnostics</Link>}
                        </Alert>}
                        <Tabs
                            activeTabId={this.state.activeTabId}
                            onChange={(event) => {
                                this.setState({
                                    activeTabId: event.detail.activeTabId
                                }, () => {
                                    this.props.searchParams.set('tab', event.detail.activeTabId)
                                    this.props.setSearchParams(this.props.searchParams)
                                })
                            }}
                            tabs={[
                                {
                                    label: 'Details',
                                    id: 'details',
                                    content: (
                                        <SpaceBetween size="l">
                                            <Container>{this.buildStrip()}</Container>
                                            <Container header={<Header variant="h2">Desktop</Header>}>
                                                <ColumnLayout columns={3} variant={"text-grid"}>
                                                    <KeyValue title="Instance type" value={this.state.session.server?.instance_type ? <Mono>{this.state.session.server.instance_type}</Mono> : undefined} type="react-node"/>
                                                    <KeyValue title="Software stack" value={this.state.session.software_stack?.name}/>
                                                    <KeyValue title="Operating system" value={Utils.getOsTitle(this.state.session.software_stack?.base_os)}/>
                                                    <KeyValue title="Project" value={this.state.session.project?.title}/>
                                                    <KeyValue title="Session type" value={this.state.session.type === 'CONSOLE' ? 'Console' : this.state.session.type === 'VIRTUAL' ? 'Virtual' : this.state.session.type}/>
                                                    <KeyValue title="Hibernation" value={this.state.session.hibernation_enabled} type="boolean"/>
                                                    <KeyValue title="Architecture" value={this.state.session.software_stack?.architecture}/>
                                                    <KeyValue title="GPU" value={!this.state.session.software_stack?.gpu || this.state.session.software_stack.gpu === 'NO_GPU' ? 'None' : this.state.session.software_stack.gpu}/>
                                                    <KeyValue title="Minimum storage" value={this.state.session.software_stack?.min_storage} type="memory"/>
                                                    <KeyValue title="Minimum memory" value={this.state.session.software_stack?.min_ram} type="memory"/>
                                                    <KeyValue title="Exempt from cleanup" value={this.state.session.cleanup_exempt} type="boolean"/>
                                                    {this.state.session.cleanup_exempt && <KeyValue title="Exemption reason" value={this.state.session.cleanup_exempt_reason}/>}
                                                    {this.state.session.cleanup_warning_sent_on && <KeyValue title="Deletion notice sent" value={clusterDateTime(this.state.session.cleanup_warning_sent_on)} mono/>}
                                                    <KeyValue title="Created" value={clusterDateTime(this.state.session.created_on)} mono/>
                                                    <KeyValue title="Updated" value={clusterDateTime(this.state.session.updated_on)} mono/>
                                                    {Utils.isNotEmpty(this.state.session.description) && <KeyValue title="Description" value={this.state.session.description}/>}
                                                </ColumnLayout>
                                            </Container>
                                            <Container header={<Header variant="h2">Identifiers</Header>}>
                                                {/* two columns with a 300px floor, so a UUID fits on one line from tablet width up */}
                                                <ColumnLayout columns={2} minColumnWidth={300} variant={"text-grid"}>
                                                    <KeyValue title="Session ID" value={this.state.session.idea_session_id} clipboard={true}/>
                                                    <KeyValue title="DCV session ID" value={this.state.session.dcv_session_id} clipboard={true}/>
                                                    {this.buildInstanceId()}
                                                    <KeyValue title="Private IP" value={this.state.session.server?.private_ip} clipboard={true}/>
                                                    <KeyValue title="Stack ID" value={this.state.session.software_stack?.stack_id} clipboard={true}/>
                                                    <KeyValue title="AMI ID" value={this.state.session.software_stack?.ami_id} clipboard={true}/>
                                                    <KeyValue title="Project ID" value={this.state.session.project?.project_id} clipboard={true}/>
                                                    <KeyValue title="Project code" value={this.state.session.project?.name}/>
                                                </ColumnLayout>
                                            </Container>
                                        </SpaceBetween>
                                    )
                                },
                                {
                                    label: 'Permissions',
                                    id: 'permissions',
                                    content: (
                                        <Container>
                                            <SpaceBetween size={'xl'}>
                                                {
                                                    this.buildPermissionTab()
                                                }
                                            </SpaceBetween>
                                        </Container>
                                    )
                                },
                                {
                                    label: 'Schedule',
                                    id: 'schedule',
                                    content: (
                                        <Container>
                                            <ColumnLayout columns={3} variant={"text-grid"}>
                                                <KeyValue title="Monday" value={Utils.getScheduleDisplay(this.state.session.schedule?.monday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Tuesday" value={Utils.getScheduleDisplay(this.state.session.schedule?.tuesday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Wednesday" value={Utils.getScheduleDisplay(this.state.session.schedule?.wednesday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Thursday" value={Utils.getScheduleDisplay(this.state.session.schedule?.thursday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Friday" value={Utils.getScheduleDisplay(this.state.session.schedule?.friday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Saturday" value={Utils.getScheduleDisplay(this.state.session.schedule?.saturday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                                <KeyValue title="Sunday" value={Utils.getScheduleDisplay(this.state.session.schedule?.sunday, this.state.workingHours.start, this.state.workingHours.end)}/>
                                            </ColumnLayout>
                                        </Container>
                                    )
                                },
                                {
                                    label: 'Health',
                                    id: 'health',
                                    disabled: this.state.session.state !== 'READY',
                                    content: (
                                        <Container>
                                            {this.state.sessionHealth ? (
                                                <SpaceBetween size="l">
                                                    <Container header={<Header variant="h3">Session</Header>}>
                                                        <ColumnLayout columns={3} variant={"text-grid"}>
                                                            <KeyValue title="Session ID" value={this.state.sessionHealth.id} clipboard={true}/>
                                                            <KeyValue title="Name" value={this.state.sessionHealth.name}/>
                                                            <KeyValue title="Owner" value={this.state.sessionHealth.owner}/>
                                                            <KeyValue title="Type" value={this.state.sessionHealth.type}/>
                                                            <KeyValue title="State" value={this.state.sessionHealth.state}/>
                                                            <KeyValue title="Created" value={clusterDateTime(this.state.sessionHealth.creation_time)} mono/>
                                                            <KeyValue title="Connections" value={this.state.sessionHealth.num_of_connections}/>
                                                            <KeyValue title="Storage root" value={this.state.sessionHealth.storage_root} clipboard={true}/>
                                                            {this.state.sessionHealth.last_disconnection_time && (
                                                                <KeyValue title="Last disconnected" value={clusterDateTime(this.state.sessionHealth.last_disconnection_time)} mono/>
                                                            )}
                                                        </ColumnLayout>
                                                    </Container>

                                                    {this.state.sessionHealth.server && (
                                                        <Container header={<Header variant="h3">Server</Header>}>
                                                            <ColumnLayout columns={3} variant={"text-grid"}>
                                                                <div>
                                                                    <KeyValue
                                                                        title="Server ID"
                                                                        value={
                                                                            <div>
                                                                                {this.state.showDecodedServerId ?
                                                                                    this.decodeServerID(this.state.sessionHealth.server.id) :
                                                                                    this.state.sessionHealth.server.id
                                                                                }
                                                                                <button type="button" className="vd-detail__toggle" onClick={this.toggleServerIdDisplay}>
                                                                                    {this.state.showDecodedServerId ? 'Show encoded' : 'Decode'}
                                                                                </button>
                                                                            </div>
                                                                        }

                                                                        type="react-node"
                                                                    />
                                                                </div>
                                                                <KeyValue title="IP address" value={this.state.sessionHealth.server.ip} clipboard={true}/>
                                                                <KeyValue title="Hostname" value={this.state.sessionHealth.server.hostname} clipboard={true}/>
                                                                <KeyValue title="DCV version" value={this.state.sessionHealth.server.version}/>
                                                                <KeyValue title="Agent version" value={this.state.sessionHealth.server.session_manager_agent_version}/>
                                                                <KeyValue title="Availability" value={this.state.sessionHealth.server.availability}/>
                                                                <KeyValue title="Console sessions" value={this.state.sessionHealth.server.console_session_count}/>
                                                                <KeyValue title="Virtual sessions" value={this.state.sessionHealth.server.virtual_session_count}/>
                                                                <KeyValue title="Web URL path" value={this.state.sessionHealth.server.web_url_path}/>
                                                            </ColumnLayout>
                                                        </Container>
                                                    )}

                                                    {this.state.sessionHealth.server?.endpoints && this.state.sessionHealth.server.endpoints.length > 0 && (
                                                        <Container header={<Header variant="h3">Endpoints</Header>}>
                                                            <ColumnLayout columns={3} variant={"text-grid"}>
                                                                {(() => {
                                                                    // Deduplicate endpoints
                                                                    const uniqueEndpoints: any[] = [];
                                                                    const seen = new Set();

                                                                    this.state.sessionHealth.server.endpoints.forEach((endpoint: any) => {
                                                                        const key = `${endpoint.protocol}:${endpoint.port}:${endpoint.web_url_path || ''}`;
                                                                        if (!seen.has(key)) {
                                                                            seen.add(key);
                                                                            uniqueEndpoints.push(endpoint);
                                                                        }
                                                                    });

                                                                    // ColumnLayout does not flatten fragment children on React 19, so each cell is emitted as a flat array element.
                                                                    return uniqueEndpoints.flatMap((endpoint: any, index: number) => ([
                                                                        <KeyValue key={`endpoint-${index}-protocol`} title={`Endpoint ${index+1} Protocol`} value={endpoint.protocol}/>,
                                                                        <KeyValue key={`endpoint-${index}-port`} title={`Endpoint ${index+1} Port`} value={endpoint.port}/>,
                                                                        <KeyValue key={`endpoint-${index}-path`} title={`Endpoint ${index+1} Path`} value={endpoint.web_url_path || '(none)'}/>
                                                                    ]));
                                                                })()}
                                                            </ColumnLayout>
                                                        </Container>
                                                    )}

                                                    {this.state.sessionHealth.server?.tags && this.state.sessionHealth.server.tags.length > 0 && (
                                                        <Container header={<Header variant="h3">Tags</Header>}>
                                                            <ColumnLayout columns={2} variant={"text-grid"}>
                                                                {this.state.sessionHealth.server.tags.map((tag: any, index: number) => (
                                                                    <KeyValue key={index} title={tag.key} value={tag.value} clipboard={true}/>
                                                                ))}
                                                            </ColumnLayout>
                                                        </Container>
                                                    )}
                                                </SpaceBetween>
                                            ) : this.buildSessionHealthStatus()}
                                        </Container>
                                    )
                                }
                            ]}/>
                    </SpaceBetween></div>
                }
            />
        )
    }
}

export default withRouter(VirtualDesktopSessionDetail)
