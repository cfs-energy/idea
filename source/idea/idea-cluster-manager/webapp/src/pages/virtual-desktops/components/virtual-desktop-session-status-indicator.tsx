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

import {StatusIndicator} from "../../../ui";
import React from "react";
import {VirtualDesktopSession, VirtualDesktopSessionState} from "../../../client/data-model";
import {StatusTone} from "../../../components/stacked-status-bar";

export interface VirtualDesktopSessionStatusIndicatorProps {
    state: VirtualDesktopSessionState
    hibernation_enabled: boolean
    // last time the session changed, used to show how long a desktop has been waiting
    updated_on?: string
    // the desktop is up but its remote session is being restarted, so it is not usable yet
    recovering?: boolean
}

const WAITING_STATES: VirtualDesktopSessionState[] = ['PROVISIONING', 'INITIALIZING', 'CREATING', 'RESUMING']

/** How long a desktop on its way up has waited ("7 h 56 min"), or '' when it is not waiting or under a minute. */
export function elapsedText(props: VirtualDesktopSessionStatusIndicatorProps): string {
    if (!props.updated_on || WAITING_STATES.indexOf(props.state) < 0) {
        return ''
    }
    const since = new Date(props.updated_on).getTime()
    if (isNaN(since)) {
        return ''
    }
    const minutes = Math.floor((Date.now() - since) / 60000)
    if (minutes < 1) {
        return ''
    }
    const hours = Math.floor(minutes / 60)
    return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`
}

export function waitedFor(props: VirtualDesktopSessionStatusIndicatorProps): string {
    const elapsed = elapsedText(props)
    return elapsed ? ` · ${elapsed}` : ''
}

// a launch or start past this is stuck more often than slow
export const SLOW_START_MINUTES = 30

export function startIsSlow(props: VirtualDesktopSessionStatusIndicatorProps): boolean {
    if (!props.updated_on || WAITING_STATES.indexOf(props.state) < 0) return false
    const since = new Date(props.updated_on).getTime()
    return !isNaN(since) && Date.now() - since > SLOW_START_MINUTES * 60000
}

/**
 * One word per state, the same on cards, the admin table, the list summary and the dashboard, so
 * every count of a state matches the rows that show it. Hibernation is a detail after the word.
 */
export function desktopStateLabel(state: VirtualDesktopSessionState | string | undefined): string {
    switch (state) {
        case 'PROVISIONING':
        case 'INITIALIZING':
        case 'CREATING':
            return 'Setting up'
        case 'READY':
            return 'Ready'
        case 'STOPPING':
            return 'Stopping'
        case 'STOPPED':
            return 'Stopped'
        case 'RESUMING':
            return 'Starting'
        case 'DELETING':
        case 'DELETED':
            return 'Terminating'
        case 'ERROR':
            return 'Failed'
    }
    return 'Unknown'
}

/** The states counted together, in the order the dashboard bar shows them; lists put failures first. */
// a group that shares its neighbour's tone is hatched, so Setting up and Starting never read as one segment
export const STATE_GROUPS: {label: string, tone: StatusTone, hatch?: boolean, states: string[]}[] = [
    {tone: 'ok' as StatusTone, states: ['READY']},
    {tone: 'info' as StatusTone, states: ['PROVISIONING', 'CREATING', 'INITIALIZING']},
    {tone: 'info' as StatusTone, hatch: true, states: ['RESUMING']},
    {tone: 'warn' as StatusTone, states: ['STOPPING']},
    {tone: 'muted' as StatusTone, states: ['STOPPED']},
    {tone: 'warn' as StatusTone, hatch: true, states: ['DELETING', 'DELETED']},
    {tone: 'danger' as StatusTone, states: ['ERROR']},
].map(group => ({...group, label: desktopStateLabel(group.states[0])}))

// the states whose instance is running, so billed by the hour
export const RUNNING_STATES = ['READY', 'PROVISIONING', 'CREATING', 'INITIALIZING', 'RESUMING', 'STOPPING']

/** A desktop whose start failed: IDEA released its host, so it can be terminated but never rebooted. A failed
 *  desktop that did get a remote session, or whose host still runs, can be. */
// shortcut: reads the controller's wording, use a host-released flag if sessions gain one
export const hostReleased = (session: VirtualDesktopSession) => session.state === 'ERROR' && !session.dcv_session_id
    && /\bhas been released\b/.test(session.failure_reason ?? '')

const hibernation = (props: VirtualDesktopSessionStatusIndicatorProps) => !props.hibernation_enabled ? ''
    : props.state === 'STOPPED' ? ' · hibernated' : props.state === 'STOPPING' ? ' · hibernating' : ''

function VirtualDesktopSessionStatusIndicator(props: VirtualDesktopSessionStatusIndicatorProps) {
    if (props.recovering) {
        return <StatusIndicator type="in-progress" colorOverride="blue">Restarting</StatusIndicator>
    }
    const label = `${desktopStateLabel(props.state)}${hibernation(props)}`
    switch (props.state) {
        case 'READY':
            return <StatusIndicator type="success">{label}</StatusIndicator>
        case 'STOPPED':
            return <StatusIndicator type="info" colorOverride="grey">{label}</StatusIndicator>
        case 'PROVISIONING':
        case 'INITIALIZING':
        case 'CREATING':
        case 'RESUMING':
            return startIsSlow(props)
                ? <StatusIndicator type="warning">{label}{waitedFor(props)} · taking longer than usual</StatusIndicator>
                : <StatusIndicator type="in-progress" colorOverride="blue">{label}{waitedFor(props)}</StatusIndicator>
        case 'STOPPING':
        case 'DELETING':
        case 'DELETED':
            return <StatusIndicator type="in-progress" colorOverride="blue">{label}</StatusIndicator>
    }
    return <StatusIndicator type="error">{label}</StatusIndicator>
}

export default VirtualDesktopSessionStatusIndicator
