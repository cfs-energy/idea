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
import VirtualDesktopSessionStatusIndicator, {desktopStateLabel, elapsedText, hostReleased, RUNNING_STATES} from "./virtual-desktop-session-status-indicator";
import ScarceSizeNotice from "./scarce-size-notice";
import {desktopTerminalReason, SHELL_LABEL, shellStore} from "../../home/terminal/shell-store";
import {DesktopShellButton, isWaiting, offersShell, openDesktopShell, waitingText} from "./desktop-shell-button";
import {isBlackFrame} from "./black-frame";
import {clusterMinutes, clusterWeekday, clusterZoneAbbr, hhmm, spanText} from "../cluster-time";
import "./desktop-card.css";

/** What the desktop costs, already formatted; absent when not known (never shown as zero). */
export interface DesktopCardCost {
    rate?: string
    // the price list was asked and has no price for this size; until then a missing rate says nothing
    noPrice?: boolean
    window?: string
    windowLabel: string
    // the cost summary could not be read
    unread?: boolean
}

export interface VirtualDesktopSessionCardProps {
    virtualDesktopClient?: VirtualDesktopClient
    compact?: boolean
    manageHref?: string
    isSharedSession?: boolean
    isActiveDirectory?: boolean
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
    onDownloadDcvSessionFile?: (session: VirtualDesktopSession) => Promise<boolean>
    onLaunchSession: (session: VirtualDesktopSession) => Promise<boolean>
    /** Opens the launch panel, for a failed desktop whose host is gone. */
    onLaunchAgain?: (session: VirtualDesktopSession) => void
    onUpdateSession?: (session: VirtualDesktopSession) => Promise<boolean>
    onUpdateSessionPermission?: (session: VirtualDesktopSession) => Promise<boolean>
    onConnectHelp?: (session: VirtualDesktopSession) => Promise<boolean>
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
            const hours = scheduledHours(schedule, workingHours)
            if (!hours?.start_up_time || !hours.shut_down_time) {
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

const RELATIVE = new Intl.RelativeTimeFormat(undefined, {numeric: 'auto'})
const AGO_STEPS: [Intl.RelativeTimeFormatUnit, number][] = [['minute', 60], ['hour', 24], ['day', 30], ['month', 12], ['year', Infinity]]

/** "Stopped 4 days ago", or undefined when no stop was recorded. Give it stopped_on: updated_on moves on every edit. */
export function stoppedAgo(stoppedOn?: string, now = Date.now()): string | undefined {
    if (!stoppedOn) return undefined
    const at = Date.parse(stoppedOn)
    if (!Number.isFinite(at)) return undefined
    const seconds = Math.max(0, (now - at) / 1000)
    if (seconds < 60) return 'Stopped just now'
    let amount = -(seconds / 60)
    for (const [unit, size] of AGO_STEPS) {
        if (Math.abs(amount) < size) return `Stopped ${RELATIVE.format(Math.round(amount), unit)}`
        amount /= size
    }
    return undefined
}

export interface PrimaryAction {
    label: string
    action?: 'connect' | 'start' | 'reboot' | 'launch' | 'info'
}

/**
 * The one button a card leads with: the next thing the user can do. While a desktop is on its way
 * there it has no action, and the card says what it waits for in place of the button.
 */
export function primaryAction(session: VirtualDesktopSession, canStart: boolean, infoShown: boolean, canReboot = false, canLaunch = false): PrimaryAction {
    if (session.recovering) return {label: 'Connect'}
    switch (session.state) {
        case 'READY':
            return {label: 'Connect', action: 'connect'}
        case 'STOPPED':
            return canStart ? {label: 'Start', action: 'start'} : {label: 'Connect'}
        case 'STOPPING':
            return {label: canStart ? 'Start' : 'Connect'}
        case 'ERROR':
            if (canLaunch && hostReleased(session)) return {label: 'Launch again', action: 'launch'}
            return canReboot ? {label: 'Reboot', action: 'reboot'} : {label: infoShown ? 'Show preview' : 'Show info', action: 'info'}
    }
    return {label: 'Connect'}
}

const TRANSITION_STATES = ['CREATING', 'INITIALIZING', 'PROVISIONING', 'RESUMING', 'STOPPING', 'DELETING', 'DELETED']

class VirtualDesktopSessionCard extends Component<VirtualDesktopSessionCardProps, VirtualDesktopSessionCardState> {

    constructor(props: VirtualDesktopSessionCardProps) {
        super(props)
        this.state = {view: 'preview'}
    }

    getSession(): VirtualDesktopSession {
        return this.props.session
    }

    private unsubscribeShell?: () => void

    // Shared desktops never show it; Windows desktops never have one, so Connect has the row to itself there.
    showShell = () => !this.props.isSharedSession && offersShell(this.getSession())

    shellReason = () => desktopTerminalReason(this.getSession(), shellStore.get())

    // the Shell button reads the targets; the menu item beside it follows the same answer
    componentDidMount() {
        if (this.showShell()) this.unsubscribeShell = shellStore.subscribe(() => this.forceUpdate())
    }

    componentWillUnmount() {
        this.unsubscribeShell?.()
    }

    canConnect = (): boolean => this.props.session.state === 'READY' && !this.props.session.recovering

    canDownloadDcvSessionFile = () => this.canConnect() && !!this.props.onDownloadDcvSessionFile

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

    canReboot = () => this.getSession().state === 'READY' || (this.getSession().state === 'ERROR' && !hostReleased(this.getSession()))

    canStop = () => this.getSession().state === 'READY' || this.getSession().state === 'STOPPING' || this.getSession().state === 'RESUMING'

    canDelete = () => !!this.getSession().state

    canStart = () => this.getSession().state === 'STOPPED'

    // the controller ignores the per-session override while the admin cap is not positive
    getIdleAutoStopOverride = (): number => {
        if (Utils.asNumber(this.props.idleAutoStopDelayMax, 0) <= 0) return 0
        return Math.min(Utils.asNumber(this.props.session.idle_autostop_delay, 0), Utils.asNumber(this.props.idleAutoStopDelayMax, 0))
    }

    hasSchedule = (): boolean => {
        const schedule = this.props.session.schedule
        return Utils.isNotEmpty(schedule?.monday) || Utils.isNotEmpty(schedule?.tuesday)
            || Utils.isNotEmpty(schedule?.wednesday) || Utils.isNotEmpty(schedule?.thursday)
            || Utils.isNotEmpty(schedule?.friday) || Utils.isNotEmpty(schedule?.saturday)
            || Utils.isNotEmpty(schedule?.sunday)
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
            {left !== undefined && <span className="vd-card__countdown"><Icon name="clock" size={12}/>Schedule ends in <span className="mono">{spanText(left)}</span></span>}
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
        if (action === 'connect') this.connect()
        else if (action === 'start') this.start()
        else if (action === 'reboot') this.props.onRebootSession?.(this.getSession()).finally()
        else if (action === 'launch') this.props.onLaunchAgain?.(this.getSession())
        else if (action === 'info') this.toggleInfo()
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

    osLabel(): string {
        const session = this.getSession()
        const raw = session.software_stack?.base_os ?? session.base_os
        const title = Utils.getOsTitle(raw)
        return title !== 'Unknown' ? title : (session.software_stack?.name ?? raw ?? '')
    }

    buildHeader() {
        const session = this.props.session
        const os = this.osLabel()
        const type = session.server?.instance_type
        const tag = this.props.isSharedSession
            ? (session.owner ? `Shared by ${session.owner}` : undefined)
            : session.project?.title
        // every state with a running instance bills by the hour, setting up included
        const running = RUNNING_STATES.includes(session.state ?? '')
        const extra = this.statusExtra()
        const state = session.state ?? 'STOPPED'
        return <div className="vd-card__head">
            <div className="vd-card__title-row">
                <h3 className="vd-card__name">{session.name}</h3>
                {!this.props.compact && running && (this.props.cost?.rate || this.props.cost?.noPrice) && <span className="vd-card__rate mono" title="On-demand price for this size while it runs">
                    {this.props.cost.rate ? `${this.props.cost.rate}/h` : <span className="vd-card__muted">No price for this size</span>}
                    {this.props.cost.rate && <span className="ui-sr-only"> per hour</span>}
                </span>}
            </div>
            <div className="vd-card__status">
                <VirtualDesktopSessionStatusIndicator state={state} hibernation_enabled={!!session.hibernation_enabled} updated_on={session.updated_on} recovering={session.recovering}/>
                {extra && <span className="vd-card__muted">· {extra}</span>}
            </div>
            {(os || type || tag) && <div className="vd-card__spec-row">
                {(os || type) && <span className="vd-card__spec">
                    {os && <span>{os}</span>}
                    {os && type && <span className="vd-card__dot" aria-hidden="true"> · </span>}
                    {type && <span className="mono">{type}</span>}
                </span>}
                {tag && <span className="vd-tag">{tag}</span>}
            </div>}
            {!this.props.compact && this.hasSchedule() && this.buildScheduleLine()}
            {!this.props.compact && !this.props.isSharedSession && this.props.virtualDesktopClient &&
                <ScarceSizeNotice session={session} client={this.props.virtualDesktopClient} onStart={this.props.onStartSession}/>}
            {!this.props.compact && this.props.projectAiAccessPending &&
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
                <dd><CopyToClipboard variant="inline" textToCopy={value ?? ''} copyButtonAriaLabel={`Copy ${name}`} copySuccessText={`${label === 'IP' ? 'IP address' : 'Instance ID'} copied`} copyErrorText={`Could not copy the ${name}`}/></dd>
            </div>)}
        </dl>
    }

    buildStrip() {
        if (this.props.compact) return null
        const conn = this.buildConnection()
        // a summary that could not be read says nothing about this desktop
        const cost = this.props.cost && (this.props.cost.window || !this.props.cost.unread)
            ? <div className="vd-card__month">{this.props.cost.window
                ? <><span className="vd-card__money mono">{this.props.cost.window}</span> {this.props.cost.windowLabel}</>
                : <span className="vd-card__muted">No cost recorded {this.props.cost.windowLabel}</span>}</div>
            : this.props.note ? <div className="vd-card__month">{this.props.note}</div> : null
        if (!conn && !cost) return null
        return <div className="vd-card__strip">{conn}{cost}</div>
    }

    getScreenshotImageUrl(): string {
        // The page caches the last capture per session; only a running desktop's capture is current.
        if (!this.props.screenshot || !this.canConnect()) return ''
        return `data:image/jpeg;base64,${this.props.screenshot}`
    }

    // the preview and placeholder connect on click; while connecting is possible they are buttons
    private connectTarget(children: React.ReactNode) {
        if (!this.canConnect()) return children
        const name = this.getSession().name || 'My desktop'
        const label = this.props.compact ? `Open ${name}` : `Connect to ${name}`
        return <button type="button" className="vd-card__connect" aria-label={label} aria-busy={this.state.pending === 'primary' || undefined} onClick={this.connect}>{children}</button>
    }

    private placeholder(children: React.ReactNode) {
        return this.connectTarget(<div className="vd-card__placeholder"><div className="vd-card__placeholder-body">{children}</div></div>)
    }

    buildScreenShotImage() {
        const session = this.getSession()
        const imageUrl = this.getScreenshotImageUrl()
        if (imageUrl && this.state.blackScreenshot === imageUrl) {
            return this.placeholder(<>
                <div>Desktop locked for security.</div>
                <div>Preview unavailable. Connect to unlock.</div>
            </>)
        }
        if (Utils.isEmpty(imageUrl)) {
            if (session.state === 'ERROR') {
                const reason = reasonForOwner(session.failure_reason)
                const summary = this.props.compact
                    ? 'Desktop failed'
                    : `This desktop failed. ${this.props.isSharedSession ? `Ask ${session.owner} to ${hostReleased(session) ? 'launch another' : 'reboot it'}.` : 'Your shared storage is not affected.'}`
                return <div className="vd-card__failure">
                    <StatusIndicator type="error">{summary}</StatusIndicator>
                    {Utils.isNotEmpty(reason) && <p className="vd-card__reason" title={reason}>{reason}</p>}
                </div>
            }
            if (session.recovering || TRANSITION_STATES.includes(session.state ?? '')) {
                const elapsed = elapsedText({state: session.state ?? 'PROVISIONING', hibernation_enabled: !!session.hibernation_enabled, updated_on: session.updated_on})
                return this.placeholder(<>
                    <Spinner/>
                    {session.recovering ? <div>Try again in a few minutes.</div> : elapsed && <div className="mono">{elapsed}</div>}
                </>)
            }
            if (session.state !== 'READY') {
                const ago = stoppedAgo(session.stopped_on)
                const canStartScreen = !this.props.isSharedSession && this.canStart() && !!this.props.onStartSession
                const starting = this.state.pending === 'primary'
                const idle = <div className="vd-card__idle">
                    {starting ? <Spinner/> : <Icon name={session.hibernation_enabled ? 'moon' : 'power'} size={22}/>}
                    {ago && <span className="vd-card__idle-main">{ago}</span>}
                    {this.props.isSharedSession
                        ? <span className="vd-card__idle-hint">Ask {session.owner} to start it</span>
                        : session.hibernation_enabled
                            ? <span className="vd-card__idle-hint">Memory saved</span>
                            : !ago && <span className="vd-card__idle-hint">Not running</span>}
                </div>
                if (!canStartScreen) return idle
                const name = session.name || 'desktop'
                return <button type="button" className="vd-card__connect vd-card__connect--rest"
                    aria-label={this.props.compact ? `Start desktop ${name}` : `Start ${name}`}
                    aria-busy={starting || undefined} onClick={this.start}>{idle}</button>
            }
            const ready = typeof this.props.previewFailed === 'string' ? this.props.previewFailed
                : this.props.previewFailed ? 'Preview unavailable. You can still connect.' : 'Preview not captured yet'
            return this.placeholder(<div>{ready}</div>)
        }
        return <div className="vd-card__shot">
            {this.connectTarget(<img alt={this.props.compact ? `Screen of ${session.name}` : 'Desktop preview'} src={imageUrl} onLoad={(event) => {
                if (isBlackFrame(event.currentTarget) && imageUrl === this.getScreenshotImageUrl()) {
                    this.setState({blackScreenshot: imageUrl})
                }
            }}/>)}
            <span className="vd-card__live mono" aria-hidden="true">live</span>
        </div>
    }

    buildSessionInfo() {
        const session = this.getSession()
        const copyable = (label: string, value?: string) => ({
            label,
            value: Utils.isEmpty(value) ? '-' : <CopyToClipboard variant="inline" textToCopy={value ?? ''} copyButtonAriaLabel={`Copy ${label}`} copySuccessText={`${label} copied`} copyErrorText={`Could not copy ${label}`}/>
        })
        const text = (label: string, value?: string) => ({label, value: Utils.isEmpty(value) ? '-' : value})
        const created = session.created_on ? new Date(session.created_on) : undefined
        return (
            <div className="vd-card__info">
                <SpaceBetween size="m">
                    <KeyValuePairs columns={2} items={[
                        text('Project', session.project?.title),
                        text('State', session.recovering ? 'Restarting' : desktopStateLabel(session.state)),
                        text('Operating system', this.osLabel()),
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
        const session = this.getSession()
        const dropDownItems: ButtonDropdownProps.ItemOrGroup[] = [{
            id: 'connect', text: 'Connect', disabled: !this.canConnect(), disabledReason: this.connectDisabledReason(), iconName: 'desktop'
        }]
        if (this.showShell()) {
            dropDownItems.push({id: 'terminal', text: SHELL_LABEL, disabled: !!this.shellReason(), disabledReason: this.shellReason(), iconName: 'command-prompt'})
        }
        if (!this.props.isSharedSession) {
            dropDownItems.push({id: 'session-permissions', text: 'Share desktop', disabled: !this.canUpdateSessionPermission(), disabledReason: this.sharingDisabledReason(), iconName: 'share'})
        }
        dropDownItems.push({
            id: 'toggle-info', text: this.state.view === 'info' ? 'Show preview' : 'Show info', iconName: this.state.view === 'info' ? 'image' : 'info'
        }, {
            id: 'connect-help', text: 'Use the DCV client app', description: "Download it and this desktop's connection file", iconName: 'download'
        })
        if (!this.props.isSharedSession) {
            dropDownItems.push({id: 'schedule', text: 'Schedule', iconName: 'status-pending'}, {
                id: 'update-session', text: 'Rename or resize', disabled: !this.canUpdateSession(), disabledReason: this.updateDisabledReason(), iconName: 'settings'
            }, {
                id: 'states', text: 'Desktop state', items: [
                    {id: 'start', text: 'Start', disabled: !this.canStart(), iconName: 'play'},
                    {id: 'stop', text: this.stopLabel(), disabled: !this.canStop(), iconName: this.getSession().hibernation_enabled ? 'stop-circle' : 'stop'},
                    {id: 'reboot', text: 'Reboot', disabled: !this.canReboot(), disabledReason: hostReleased(session) ? 'Its host is gone. Terminate this desktop and launch another.' : undefined, iconName: 'power'},
                    {id: 'terminate', text: 'Terminate', disabled: !this.canDelete(), iconName: 'trash'}
                ]
            })
        }
        return dropDownItems
    }

    onMenuItem = (id: string) => {
        const session = this.getSession()
        switch (id) {
            case 'terminate': this.props.onDeleteSession?.(session).finally(); break
            case 'terminal': openDesktopShell(session); break
            case 'connect': this.connect(); break
            case 'stop': this.props.onStopSession?.(session).finally(); break
            case 'start': this.start(); break
            case 'reboot': this.props.onRebootSession?.(session).finally(); break
            case 'toggle-info': this.toggleInfo(); break
            case 'connect-help': this.props.onConnectHelp?.(session).finally(); break
            case 'schedule': this.props.onShowSchedule?.(session).finally(); break
            case 'update-session': this.props.onUpdateSession?.(session).finally(); break
            case 'session-permissions': this.props.onUpdateSessionPermission?.(session).finally(); break
        }
    }

    // Stop sits under the pair while the desktop runs; Terminate stays in the Actions menu, so a destructive action never sits beside Start
    buildSecondary() {
        if (this.props.compact || this.props.isSharedSession || !this.canStop() || !this.props.onStopSession) return null
        return <Button onClick={() => this.onMenuItem('stop')}>{this.stopLabel()}</Button>
    }

    buildActions() {
        const session = this.getSession()
        const waiting = isWaiting(session)
        if (this.props.compact) {
            const primary = primaryAction(session, !!this.props.onStartSession, false, false)
            const name = session.name ?? 'desktop'
            const aria = primary.action === 'connect' ? `Connect to ${name}` : primary.action === 'start' ? `Start ${name}` : undefined
            return <div className="vd-card__actions">
                <div className="vd-card__pair">
                    {waiting ? <p className="vd-card__waiting">{waitingText(session)}</p>
                        : (primary.action === 'connect' || primary.action === 'start') && <Button
                            variant="primary" className="vd-card__key" ariaLabel={aria}
                            loading={this.state.pending === 'primary'} onClick={() => this.onPrimaryAction(primary.action)}>{primary.label}</Button>}
                    <DesktopShellButton session={session} className="vd-card__key vd-card__key--half"/>
                    {this.props.manageHref && <Button className="vd-card__manage" href={this.props.manageHref} ariaLabel={`Manage ${name}`}>Manage</Button>}
                </div>
            </div>
        }
        const primary = primaryAction(session, !this.props.isSharedSession && !!this.props.onStartSession, this.state.view === 'info',
            !this.props.isSharedSession && !!this.props.onRebootSession && this.canReboot(),
            !this.props.isSharedSession && !!this.props.onLaunchAgain)
        const secondary = this.buildSecondary()
        const dcv = this.canDownloadDcvSessionFile()
        // a shared desktop is the owner's to manage: no menu
        const menu = !this.props.isSharedSession && <ButtonDropdown variant="icon" ariaLabel="Actions" expandableGroups
            onItemClick={(event) => this.onMenuItem(event.detail.id)} items={this.buildActionDropDownItems()}/>
        // waiting cards keep Stop beside the waiting line on one row so there is no lone button with a gap
        const oneRow = !dcv && (!secondary || waiting)
        return <div className="vd-card__actions">
            <div className="vd-card__pair">
                {waiting ? <p className="vd-card__waiting">{waitingText(session, !this.props.isSharedSession)}</p> : <Button
                    variant={primary.action === 'connect' || primary.action === 'start' || primary.action === 'launch' ? 'primary' : 'normal'}
                    className="vd-card__key"
                    disabled={primary.action === undefined}
                    disabledReason={primary.action === undefined ? this.connectDisabledReason() : undefined}
                    loading={this.state.pending === 'primary'}
                    onClick={() => this.onPrimaryAction(primary.action)}>{primary.label}</Button>}
                {!this.props.isSharedSession && <DesktopShellButton session={session} className="vd-card__key vd-card__key--half"/>}
                {oneRow && secondary}
                {oneRow && menu}
            </div>
            {!oneRow && <div className="vd-card__row">
                {secondary ?? <span/>}
                <div className="vd-card__tools">
                    {dcv && <Button iconName="download"
                        loading={this.state.pending === 'download'}
                        onClick={() => this.runOnce('download', () => this.props.onDownloadDcvSessionFile?.(this.getSession()))}>DCV client file</Button>}
                    {menu}
                </div>
            </div>}
        </div>
    }

    render() {
        const session = this.getSession()
        const info = !this.props.compact && this.state.view === 'info'
        const rest = !info && !session.recovering && session.state === 'STOPPED'
        const pending = !info && (session.recovering || TRANSITION_STATES.includes(session.state ?? ''))
        return <article className={`vd-card${this.props.compact ? ' vd-card--compact' : ''}${info ? ' vd-card--info' : ''}`} aria-label={session.name || 'Desktop'}>
            {this.buildHeader()}
            <div className={`vd-card__preview${rest ? ' vd-card__preview--rest' : ''}${info ? ' vd-card__preview--info' : ''}${session.state === 'ERROR' && !info ? ' vd-card__preview--failed' : ''}${pending ? ' vd-card__preview--pending' : ''}`}>
                {info ? this.buildSessionInfo() : this.buildScreenShotImage()}
            </div>
            {!info && this.buildStrip()}
            {this.buildActions()}
        </article>
    }
}

export default VirtualDesktopSessionCard
