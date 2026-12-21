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

import {VirtualDesktopClient} from "../../../client";
import {VirtualDesktopSchedule, VirtualDesktopSession, VirtualDesktopWeekSchedule} from "../../../client/data-model";
import React, {Component} from "react";
import Utils from "../../../common/utils";
import {AppContext} from "../../../common";
import {Button, ButtonDropdown, ButtonDropdownProps, CopyToClipboard, ExpandableSection, Icon, KeyValuePairs, Popover, SpaceBetween, Spinner, StatusIndicator} from "../../../ui";
import VirtualDesktopSessionStatusIndicator, {desktopStateLabel, elapsedText, RUNNING_STATES} from "./virtual-desktop-session-status-indicator";
import ScarceSizeNotice from "./scarce-size-notice";
import {desktopTerminalReason, shellStore, terminalEnabled} from "../../home/terminal/shell-store";
import {hasAccess} from "../../../navigation/task-navigation";
import {clusterMinutes, clusterWeekday, clusterZoneAbbr, hhmm, spanText} from "../cluster-time";
import "../desktops.css";

/** What the desktop costs, already formatted; absent when not known (never shown as zero). */
export interface DesktopCardCost {
    rate?: string
    window?: string
    windowLabel: string
}

interface VirtualDesktopSessionCardProps {
    virtualDesktopClient: VirtualDesktopClient
    isSharedSession?: boolean
    isActiveDirectory: boolean
    session: VirtualDesktopSession
    projectAiAccessPending?: boolean
    idleAutoStopDelayMax?: number
    workingHours?: WorkingHours
    screenshot?: string
    // true, or the controller's reason when it gave one (the owner left the desktop's project)
    previewFailed?: boolean | string
    cost?: DesktopCardCost
    // a line in the cost's place where there is no cost to show: when a shared desktop's access ends
    note?: React.ReactNode
    onDeleteSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onStartSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onStopSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onRebootSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onDownloadDcvSessionFile: (session: VirtualDesktopSession) => Promise<boolean>
    onLaunchSession: (session: VirtualDesktopSession) => Promise<boolean>
    onUpdateSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onUpdateSessionPermission?: (session: VirtualDesktopSession) => Promise<boolean>
    onConnectHelp: (session: VirtualDesktopSession) => Promise<boolean>
    onShowSchedule?: (session: VirtualDesktopSession) => Promise<boolean>
}

interface VirtualDesktopSessionCardState {
    view: string
    blackScreenshot?: string
    // the slow request this card is waiting on: start or connect behind the primary button, or the client file
    pending?: 'primary' | 'download'
}

const clusterTimeZone = () => AppContext.get().getClusterSettingsService().getClusterTimeZone()

function todaySchedule(session: VirtualDesktopSession, timezone?: string): VirtualDesktopSchedule | undefined {
    return session.schedule?.[clusterWeekday(timezone)]
}

export interface WorkingHours {
    start_up_time?: string
    shut_down_time?: string
}

/** the cluster's timezone abbreviation: schedules run on cluster time, not the viewer's */
function clusterZone(timezone?: string): string {
    const abbr = clusterZoneAbbr(timezone)
    return abbr ? ` ${abbr}` : ''
}

// the hours today's schedule keeps the desktop up, on the cluster clock
function scheduledHours(schedule: VirtualDesktopSchedule | undefined, workingHours?: WorkingHours): WorkingHours | undefined {
    if (schedule?.schedule_type === 'WORKING_HOURS' && workingHours?.start_up_time) return workingHours
    if (schedule?.schedule_type === 'WORKING_HOURS' || schedule?.schedule_type === 'CUSTOM_SCHEDULE') return schedule
    return undefined
}

/**
 * What today's schedule will do to the desktop, in plain words. A scheduled stop only happens once
 * the desktop is idle, so it is never described as a fixed stop time.
 */
export function describeSchedule(schedule: VirtualDesktopSchedule | undefined, idleMinutes: number, workingHours?: WorkingHours, timezone?: string): string {
    const whenIdle = idleMinutes > 0 ? `after ${idleMinutes} min idle` : 'when idle'
    switch (schedule?.schedule_type) {
        case 'START_ALL_DAY':
            return 'Always on'
        case 'STOP_ON_IDLE':
            return `Stops ${whenIdle}`
        case 'WORKING_HOURS':
        case 'CUSTOM_SCHEDULE': {
            const hours = scheduledHours(schedule, workingHours)!
            if (!hours.start_up_time || !hours.shut_down_time) {
                return `Stops ${whenIdle} outside working hours`
            }
            return `Runs ${hours.start_up_time}–${hours.shut_down_time}${clusterZone(timezone)}, then stops ${whenIdle}`
        }
    }
    return 'No schedule today'
}

/**
 * Minutes until today's scheduled hours end and an idle stop can happen, on the cluster clock.
 * Undefined when today's schedule has no end, or it has already passed.
 */
export function idleStopIn(schedule: VirtualDesktopSchedule | undefined, workingHours: WorkingHours | undefined, timezone: string | undefined, now: Date = new Date()): number | undefined {
    const end = hhmm(scheduledHours(schedule, workingHours)?.shut_down_time)
    if (end === undefined) return undefined
    const left = end - clusterMinutes(timezone, now)
    return left > 0 ? left : undefined
}

function describeDay(schedule: VirtualDesktopSchedule | undefined, workingHours?: WorkingHours): string {
    switch (schedule?.schedule_type) {
        case 'WORKING_HOURS':
            return workingHours?.start_up_time ? `Working hours (${workingHours.start_up_time}–${workingHours.shut_down_time})` : 'Working hours'
        case 'START_ALL_DAY':
            return 'Always on'
        case 'STOP_ON_IDLE':
            return 'Stops when idle'
        case 'CUSTOM_SCHEDULE':
            return `${schedule.start_up_time}–${schedule.shut_down_time}`
    }
    return 'No schedule'
}

/** The reason as the desktop's owner reads it. The log location at its end is for administrators. */
export function reasonForOwner(reason?: string): string {
    return (reason ?? '').replace(/\s*The host startup log is kept in CloudWatch Logs:[\s\S]*$/, '')
}

export interface PrimaryAction {
    label: string
    action?: 'connect' | 'start' | 'reboot' | 'info'
}

/**
 * The one button a card leads with: the next thing the user can do. While a desktop is on its way
 * there the button already names that action, disabled, so the row keeps its shape when it is ready.
 */
export function primaryAction(session: VirtualDesktopSession, canStart: boolean, infoShown: boolean, canReboot = false): PrimaryAction {
    if (session.recovering) return {label: 'Connect'}
    switch (session.state) {
        case 'READY':
            return {label: 'Connect', action: 'connect'}
        case 'STOPPED':
            return canStart ? {label: 'Start', action: 'start'} : {label: 'Connect'}
        case 'STOPPING':
            return {label: canStart ? 'Start' : 'Connect'}
        case 'ERROR':
            return canReboot ? {label: 'Reboot', action: 'reboot'} : {label: infoShown ? 'Show preview' : 'Show info', action: 'info'}
    }
    return {label: 'Connect'}
}

// on the way to ready: the pair keeps Terminal, disabled, so it holds its shape when the desktop gets there
const TOWARD_READY = ['CREATING', 'INITIALIZING', 'PROVISIONING', 'RESUMING']
const TRANSITION_STATES = ['CREATING', 'INITIALIZING', 'PROVISIONING', 'RESUMING', 'STOPPING', 'DELETING', 'DELETED']

class VirtualDesktopSessionCard extends Component<VirtualDesktopSessionCardProps, VirtualDesktopSessionCardState> {

    constructor(props: VirtualDesktopSessionCardProps) {
        super(props);
        this.state = {
            view: 'preview'
        }
    }

    getSession(): VirtualDesktopSession {
        return this.props.session
    }

    private unsubscribeShell?: () => void

    // Terminal is for the owner's Linux desktops; shared desktops never show it.
    // Windows desktops never get one, so Connect has the row to itself there.
    showTerminal = () => !this.props.isSharedSession && !this.getSession().base_os?.includes('windows') && terminalEnabled() && hasAccess(AppContext.get(), 'cluster')

    terminalReason = () => desktopTerminalReason(this.getSession(), shellStore.get())

    openTerminal = () => shellStore.open(`desktop:${this.getSession().idea_session_id}`, this.getSession().name || 'My desktop')

    componentDidMount() {
        if (!this.showTerminal()) return
        this.unsubscribeShell = shellStore.subscribe(() => this.forceUpdate())
        void shellStore.loadTargets(AppContext.get().client().terminal())
    }

    componentDidUpdate(previous: VirtualDesktopSessionCardProps) {
        // A desktop that just became ready may not have been a target when the list was read.
        if (this.showTerminal() && previous.session.state !== this.getSession().state && this.getSession().state === 'READY') {
            void shellStore.loadTargets(AppContext.get().client().terminal(), true)
        }
    }

    componentWillUnmount() {
        this.unsubscribeShell?.()
    }

    canConnect = (): boolean => this.props.session.state === 'READY' && !this.props.session.recovering

    canDownloadDcvSessionFile = () => this.canConnect()

    canUpdateSession = () => this.getSession().state === 'STOPPED'

    canUpdateSessionPermission = () => {
        if (this.getSession().base_os?.includes('windows') && !this.props.isActiveDirectory) {
            return false
        }
        return !this.isTerminating()
    }

    isTerminating = () => this.getSession().state === 'DELETING' || this.getSession().state === 'DELETED'

    connectDisabledReason = () => {
        if (this.isTerminating()) return 'This desktop is being terminated.'
        if (this.getSession().recovering) return 'Restarting. Try again in a few minutes.'
        if (this.getSession().state === 'STOPPING') return 'You can start it again once it has stopped.'
        return 'You can connect when the desktop is ready.'
    }

    sharingDisabledReason = () => this.isTerminating()
        ? 'This desktop is being terminated.'
        : 'Windows desktops can only be shared on a cluster that uses Active Directory.'

    updateDisabledReason = () => this.isTerminating()
        ? 'This desktop is being terminated.'
        : 'Stop the desktop to rename or resize it.'

    canReboot = () => this.getSession().state === 'READY' || this.getSession().state === 'ERROR'

    canStop = () => this.getSession().state === 'READY' || this.getSession().state === 'STOPPING' || this.getSession().state === 'RESUMING'

    canDelete = () => {
        const status = this.getSession().state
        return !!status;
    }

    canStart = () => this.getSession().state === 'STOPPED'

    // the controller ignores the per-session override while the admin cap is not positive
    getIdleAutoStopOverride = (): number => {
        if (Utils.asNumber(this.props.idleAutoStopDelayMax, 0) <= 0) {
            return 0
        }
        return Math.min(Utils.asNumber(this.props.session.idle_autostop_delay, 0), Utils.asNumber(this.props.idleAutoStopDelayMax, 0))
    }

    hasSchedule = (): boolean => {
        const schedule = this.props.session.schedule
        return Utils.isNotEmpty(schedule?.monday)
            || Utils.isNotEmpty(schedule?.tuesday)
            || Utils.isNotEmpty(schedule?.wednesday)
            || Utils.isNotEmpty(schedule?.thursday)
            || Utils.isNotEmpty(schedule?.friday)
            || Utils.isNotEmpty(schedule?.saturday)
            || Utils.isNotEmpty(schedule?.sunday);
    }

    buildScheduleLine() {
        const session = this.props.session
        const timezone = clusterTimeZone()
        const days: [string, keyof VirtualDesktopWeekSchedule][] = [['Monday', 'monday'], ['Tuesday', 'tuesday'], ['Wednesday', 'wednesday'], ['Thursday', 'thursday'], ['Friday', 'friday'], ['Saturday', 'saturday'], ['Sunday', 'sunday']]
        const today = todaySchedule(session, timezone)
        // the countdown only means something while the desktop runs
        const left = session.state === 'READY' ? idleStopIn(today, this.props.workingHours, timezone) : undefined
        return <div className="vd-card__schedule">
            <Popover
                dismissAriaLabel="Close"
                header="Weekly schedule"
                triggerType="text-inline"
                content={
                    <KeyValuePairs columns={2} items={days.map(([label, key]) => ({label, value: describeDay(session.schedule?.[key], this.props.workingHours)}))}/>
                }
            >
                <Icon name="calendar" size={12}/>{describeSchedule(today, this.getIdleAutoStopOverride(), this.props.workingHours, timezone)}
            </Popover>
            {left !== undefined && <span className="vd-card__countdown">{/* shortcut: a local clock glyph, the icon set has none; add 'clock' to ui/icons.tsx and use <Icon> */}<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>Schedule ends in <span className="mono">{spanText(left)}</span></span>}
        </div>
    }

    // A second click while the request is out does nothing. The flag is not state, which would only
    // update after the click that needs to see it.
    private requestOut = false

    private runOnce = (pending: 'primary' | 'download', request: () => Promise<boolean> | undefined) => {
        if (this.requestOut) return
        const result = request()
        if (!result) return
        this.requestOut = true
        this.setState({pending})
        result.finally(() => {
            this.requestOut = false
            this.setState({pending: undefined})
        })
    }

    connect = () => this.runOnce('primary', () => this.props.onLaunchSession(this.getSession()))

    start = () => this.runOnce('primary', () => this.props.onStartSession?.(this.getSession()))

    onPrimaryAction = (action: PrimaryAction['action']) => {
        if (action === 'connect') {
            this.connect()
        } else if (action === 'start') {
            this.start()
        } else if (action === 'reboot') {
            this.props.onRebootSession?.(this.getSession()).finally()
        } else if (action === 'info') {
            this.toggleInfo()
        }
    }

    toggleInfo = () => this.setState({view: this.state.view === 'info' ? 'preview' : 'info'})

    // what is happening on the status line, after the state word
    statusExtra(): string | undefined {
        const session = this.getSession()
        if (session.state === 'READY' && !session.recovering && (session.connection_count ?? 0) > 0) {
            return session.connection_count === 1 ? '1 connected' : `${session.connection_count} connected`
        }
        return undefined
    }

    buildHeader() {
        const session = this.props.session
        // the OS is a name, set in the sans; only the instance type is data, in the mono face
        const os = Utils.getOsTitle(session.software_stack?.base_os)
        const type = session.server?.instance_type
        const details = Utils.isNotEmpty(os) || Utils.isNotEmpty(type) ? <>
            {Utils.isNotEmpty(os) && os}{Utils.isNotEmpty(os) && Utils.isNotEmpty(type) && ' · '}{Utils.isNotEmpty(type) && <span className="mono">{type}</span>}
        </> : null
        // every state with a running instance bills by the hour, setting up included
        const running = RUNNING_STATES.includes(session.state ?? '')
        const extra = this.statusExtra()
        return <div className="vd-card__head">
            <div className="vd-card__title-row">
                <h3 className="vd-card__name">{session.name}{this.props.isSharedSession && `: ${session.owner}`}</h3>
                {/* a stopped desktop costs nothing per hour; its preview already says it is not running */}
                {this.props.cost && running && <span className="vd-card__rate mono" title="Hourly rate from this size's recorded cost">
                    {this.props.cost.rate ? `${this.props.cost.rate}/h` : <span className="vd-card__muted">No rate yet</span>}
                    {this.props.cost.rate && <span className="ui-sr-only"> per hour</span>}
                </span>}
            </div>
            {details && <div className="vd-card__spec">{details}</div>}
            <div className="vd-card__status">
                <VirtualDesktopSessionStatusIndicator state={session.state!} hibernation_enabled={session.hibernation_enabled!} updated_on={session.updated_on} recovering={session.recovering}/>
                {extra && <span className="vd-card__muted">· {extra}</span>}
                {/* one tag style for projects: the stack detail's chips */}
                {Utils.isNotEmpty(session.project?.title) && <span className="vd-tag">{session.project?.title}</span>}
            </div>
            {this.hasSchedule() && this.buildScheduleLine()}
            {!this.props.isSharedSession && <ScarceSizeNotice session={session} client={this.props.virtualDesktopClient} onStart={this.props.onStartSession}/>}
            {this.props.projectAiAccessPending &&
                <StatusIndicator type="warning">This desktop cannot use the project's AI models yet. {this.canStart()
                    ? 'Start it and it will come up with them.'
                    : 'It is moved onto them automatically, usually within 30 minutes.'}</StatusIndicator>}
        </div>
    }

    // what a person connecting another way (DCV client, ssh, support) asks for: on the card, copyable
    buildConnection() {
        const server = this.getSession().server
        const rows: [string, string, string | undefined][] = [['Instance', 'instance ID', server?.instance_id], ['IP', 'IP address', server?.private_ip]]
        const shown = rows.filter(([, , value]) => Utils.isNotEmpty(value))
        if (shown.length === 0) return null
        return <dl className="vd-card__conn" aria-label="Connection details">
            {shown.map(([label, name, value]) => <div key={label} className="vd-card__conn-row">
                <dt>{label}</dt>
                <dd><CopyToClipboard variant="inline" textToCopy={value!} copyButtonAriaLabel={`Copy ${name}`} copySuccessText={`${label === 'IP' ? 'IP address' : 'Instance ID'} copied`} copyErrorText={`Could not copy the ${name}`}/></dd>
            </div>)}
        </dl>
    }

    getScreenshotImageUrl(): string {
        // The page caches the last capture per session; only a running desktop's capture is current.
        if (!this.props.screenshot || !this.canConnect()) {
            return ''
        }
        return `data:image/jpeg;base64,${this.props.screenshot}`
    }

    // the preview and placeholder connect on click; while connecting is possible they are buttons
    private connectTarget(children: React.ReactNode) {
        if (!this.canConnect()) return children
        return <button type="button" className="vd-card__connect" aria-label={`Connect to ${this.getSession().name || 'My desktop'}`} onClick={() => this.connect()}>{children}</button>
    }

    private placeholder(children: React.ReactNode) {
        return this.connectTarget(<div className="virtual-desktop-placeholder-image">{children}</div>)
    }

    buildScreenShotImage() {
        const imageUrl = this.getScreenshotImageUrl()
        if (imageUrl && this.state.blackScreenshot === imageUrl) {
            return this.placeholder(<div className="virtual-desktop-placeholder-status">
                <div>Desktop locked for security.</div>
                <div>Preview unavailable. Connect to unlock.</div>
            </div>)
        }
        if (Utils.isEmpty(imageUrl)) {
            const session = this.getSession()
            // No screenshot: the same slot says what the status line cannot. In-between states get a
            // spinner and how long it has been (the state word is on the status line); a failed
            // desktop gets its reason; a stopped one says it is not running.
            if (session.state === 'ERROR') {
                const reason = reasonForOwner(session.failure_reason)
                return <div className="vd-card__failure">
                    <StatusIndicator type="error">This desktop failed. {this.props.isSharedSession
                        ? `Ask ${session.owner} to reboot it.`
                        : 'Your shared storage is not affected.'}</StatusIndicator>
                    {Utils.isNotEmpty(reason) && <p className="vd-card__reason" title={reason}>{reason}</p>}
                </div>
            }
            if (session.recovering || TRANSITION_STATES.includes(session.state ?? '')) {
                const elapsed = elapsedText({state: session.state!, hibernation_enabled: !!session.hibernation_enabled, updated_on: session.updated_on})
                return this.placeholder(<div className="virtual-desktop-placeholder-status">
                    <Spinner/>
                    {session.recovering ? <div>Try again in a few minutes.</div> : elapsed && <div className="mono">{elapsed}</div>}
                </div>)
            }
            if (session.state !== 'READY') {
                return <div className="vd-card__idle"><Icon name="desktop"/><span>Not running</span>
                    <span className="vd-card__idle-hint">{this.props.isSharedSession ? `Ask ${session.owner} to start it` : 'Start it to connect'}</span></div>
            }
            const ready = typeof this.props.previewFailed === 'string' ? this.props.previewFailed
                : this.props.previewFailed ? 'Preview unavailable. You can still connect.' : 'Preview not captured yet'
            return this.placeholder(<div className="virtual-desktop-placeholder-status"><div>{ready}</div></div>)
        }
        return <div className="vd-card__shot">
            {this.connectTarget(<img alt="Desktop preview" src={imageUrl} onLoad={(event) => {
                try {
                    const canvas = document.createElement('canvas')
                    canvas.width = canvas.height = 32
                    const context = canvas.getContext('2d')
                    if (!context) return
                    context.drawImage(event.currentTarget, 0, 0, 32, 32)
                    const pixels = context.getImageData(0, 0, 32, 32).data
                    // Allow JPEG noise, but require every sampled RGB channel to be near black.
                    const black = pixels.length > 0 && pixels.every((value, index) => index % 4 === 3 || value <= 8)
                    if (black && imageUrl === this.getScreenshotImageUrl()) {
                        this.setState({blackScreenshot: imageUrl})
                    }
                } catch {
                    // Canvas/decode failures must leave the preview and Connect action usable.
                }
            }}/>)}
            <span className="vd-card__live mono" aria-hidden="true">live</span>
        </div>
    }

    buildSessionInfo() {
        const session = this.getSession()
        const copyable = (label: string, value?: string) => ({
            label,
            value: Utils.isEmpty(value) ? '-' : <CopyToClipboard variant="inline" textToCopy={value!} copyButtonAriaLabel={`Copy ${label}`} copySuccessText={`${label} copied`} copyErrorText={`Could not copy ${label}`}/>
        })
        const text = (label: string, value?: string) => ({label, value: Utils.isEmpty(value) ? '-' : value})
        const created = session.created_on ? new Date(session.created_on) : undefined
        return (
            <div className="vd-card__info">
                <SpaceBetween size="m">
                    <KeyValuePairs columns={2} items={[
                        text('Project', session.project?.title),
                        text('State', session.recovering ? 'Restarting' : desktopStateLabel(session.state)),
                        text('Operating system', Utils.getOsTitle(session.software_stack?.base_os)),
                        text('Size', session.server?.instance_type),
                        text('Created', created && !isNaN(created.getTime()) ? created.toLocaleString() : undefined)
                    ]}/>
                    <ExpandableSection headerText="Technical details">
                        <KeyValuePairs columns={2} items={[
                            copyable('Desktop ID', session.idea_session_id),
                            copyable('Remote session ID', session.dcv_session_id),
                            copyable('Instance ID', session.server?.instance_id),
                            copyable('Private IP', session.server?.private_ip),
                            text('Image ID', session.software_stack?.ami_id)
                        ]}/>
                    </ExpandableSection>
                </SpaceBetween>
            </div>
        )
    }

    stopLabel = () => this.getSession().state === 'STOPPING' ? 'Force stop' : this.getSession().hibernation_enabled ? 'Hibernate' : 'Stop'

    buildActionDropDownItems(): ButtonDropdownProps.ItemOrGroup[] {
        const dropDownItems: ButtonDropdownProps.ItemOrGroup[] = [{
            id: "connect",
            text: "Connect",
            disabled: !this.canConnect(),
            disabledReason: this.connectDisabledReason(),
            iconName: "desktop"
        }]

        if (this.showTerminal()) {
            dropDownItems.push({
                id: "terminal",
                text: "Terminal",
                disabled: !!this.terminalReason(),
                disabledReason: this.terminalReason(),
                iconName: "command-prompt"
            })
        }

        if (!this.props.isSharedSession) {
            dropDownItems.push({
                id: "session-permissions",
                text: "Share desktop",
                disabled: !this.canUpdateSessionPermission(),
                disabledReason: this.sharingDisabledReason(),
                iconName: "share"
            })
        }

        dropDownItems.push({
            id: "toggle-info",
            text: (this.state.view === 'info') ? 'Show preview' : 'Show info',
            iconName: (this.state.view === 'info') ? 'image' : 'info'
        }, {
            id: "connect-help",
            text: "Use the DCV client app",
            description: "Download it and this desktop's connection file",
            iconName: "download"
        })

        if (!this.props.isSharedSession) {
            dropDownItems.push({
                id: "schedule",
                text: 'Schedule',
                iconName: 'status-pending'
            }, {
                id: "update-session",
                text: "Rename or resize",
                disabled: !this.canUpdateSession(),
                disabledReason: this.updateDisabledReason(),
                iconName: 'settings'
            }, {
                id: "states",
                text: "Desktop state",
                items: [
                    {id: "start", text: "Start", disabled: !this.canStart(), iconName: 'play'},
                    {id: "stop", text: this.stopLabel(), disabled: !this.canStop(), iconName: this.getSession().hibernation_enabled ? 'stop-circle' : 'stop'},
                    {id: "reboot", text: "Reboot", disabled: !this.canReboot(), iconName: 'power'},
                    {id: "terminate", text: "Terminate", disabled: !this.canDelete(), iconName: 'trash'}
                ]
            })
        }
        return dropDownItems
    }

    onMenuItem = (id: string) => {
        const session = this.getSession()
        switch (id) {
            case 'terminate': this.props.onDeleteSession?.(session).finally(); break
            case 'terminal': this.openTerminal(); break
            case 'connect': this.connect(); break
            case 'stop': this.props.onStopSession?.(session).finally(); break
            case 'start': this.start(); break
            case 'reboot': this.props.onRebootSession?.(session).finally(); break
            case 'toggle-info': this.toggleInfo(); break
            case 'connect-help': this.props.onConnectHelp(session).finally(); break
            case 'schedule': this.props.onShowSchedule?.(session).finally(); break
            case 'update-session': this.props.onUpdateSession?.(session).finally(); break
            case 'session-permissions': this.props.onUpdateSessionPermission?.(session).finally(); break
        }
    }

    // Stop sits under the pair while the desktop runs; Terminate stays in the Actions menu, so a destructive action
    // never sits beside Start
    buildSecondary() {
        if (this.props.isSharedSession || !this.canStop() || !this.props.onStopSession) return null
        return <Button onClick={() => this.onMenuItem('stop')}>{this.stopLabel()}</Button>
    }

    // Terminal joins the primary while the desktop runs or is on its way there, so the pair holds its shape when
    // it gets there; a stopped, stopping or failed desktop has no shell to open, and the menu says why
    showTerminalKey = () => this.showTerminal() && ['READY', ...TOWARD_READY].includes(this.getSession().state ?? '')

    buildActions() {
        const session = this.getSession()
        const primary = primaryAction(session, !this.props.isSharedSession && !!this.props.onStartSession, this.state.view === 'info',
            !this.props.isSharedSession && !!this.props.onRebootSession && this.canReboot())
        const name = session.name || 'My desktop'
        const secondary = this.buildSecondary()
        const dcv = this.canDownloadDcvSessionFile()
        // a shared desktop is the owner's to manage: no menu
        const menu = !this.props.isSharedSession && <ButtonDropdown variant="icon" ariaLabel="Actions" expandableGroups
            onItemClick={(event) => this.onMenuItem(event.detail.id)} items={this.buildActionDropDownItems()}/>
        // nothing else to say on a second row: the menu ends the first
        const oneRow = !secondary && !dcv
        return <div className="vd-card__actions">
            <div className="vd-card__pair">
                <Button
                    // copper for the next step on a desktop: Start when it is stopped, Connect (and Terminal beside it) when it runs
                    variant={primary.action === 'connect' || primary.action === 'start' ? 'primary' : 'normal'}
                    className="vd-card__key"
                    disabled={primary.action === undefined}
                    disabledReason={primary.action === undefined ? this.connectDisabledReason() : undefined}
                    loading={this.state.pending === 'primary'}
                    onClick={() => this.onPrimaryAction(primary.action)}>{primary.label}</Button>
                {this.showTerminalKey() && <Button variant="primary" className="vd-card__key" iconName="command-prompt"
                    ariaLabel={`Open a shell on ${name}`}
                    disabled={!!this.terminalReason()}
                    disabledReason={this.terminalReason()}
                    onClick={this.openTerminal}>Terminal</Button>}
                {oneRow && menu}
            </div>
            {!oneRow && <div className="vd-card__row">
                {secondary ?? <span/>}
                <div className="vd-card__tools">
                    {dcv && <Button iconName="download"
                        loading={this.state.pending === 'download'}
                        onClick={() => this.runOnce('download', () => this.props.onDownloadDcvSessionFile(this.getSession()))}>DCV client file</Button>}
                    {menu}
                </div>
            </div>}
        </div>
    }

    render() {
        const session = this.getSession()
        const info = this.state.view === 'info'
        // name, state and OS lead, so titles line up across a row whatever the preview holds. A running desktop
        // (or one on its way) keeps a 16:9 slot, the shape it takes when you connect; a stopped one gets a quiet
        // band that only grows to fill a row beside a taller card
        const rest = !info && !session.recovering && session.state === 'STOPPED'
        // on its way somewhere: 16:9 beside other cards, a one-line strip on a phone where cards stack
        const pending = !info && (session.recovering || TRANSITION_STATES.includes(session.state ?? ''))
        return <article className="vd-card" aria-label={session.name || 'Desktop'}>
            <div className="vd-card__top">{this.buildHeader()}</div>
            <div className={`vd-card__preview${rest ? ' vd-card__preview--rest' : ''}${info ? ' vd-card__preview--info' : ''}${session.state === 'ERROR' && !info ? ' vd-card__preview--failed' : ''}${pending ? ' vd-card__preview--pending' : ''}`}>
                {info ? this.buildSessionInfo() : this.buildScreenShotImage()}
            </div>
            <div className="vd-card__body">
                {!info && this.buildConnection()}
                {this.props.cost && <div className="vd-card__month">{this.props.cost.window
                    ? <><span className="vd-card__money mono">{this.props.cost.window}</span> {this.props.cost.windowLabel}</>
                    : <span className="vd-card__muted">No cost recorded, {this.props.cost.windowLabel}</span>}</div>}
                {!this.props.cost && this.props.note && <div className="vd-card__month">{this.props.note}</div>}
                {this.buildActions()}
            </div>
        </article>
    }
}

export default VirtualDesktopSessionCard
