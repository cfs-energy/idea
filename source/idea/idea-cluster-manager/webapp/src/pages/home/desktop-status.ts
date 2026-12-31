import type {StatusIndicatorProps} from "../../ui";

/** One word per desktop state, the same on Home and in the jump box. */
const DESKTOP_STATUS: {[state: string]: {type: StatusIndicatorProps.Type, text: string, rank: number}} = {
    READY: {type: 'success', text: 'Running', rank: 0},
    PROVISIONING: {type: 'pending', text: 'Starting', rank: 1},
    CREATING: {type: 'pending', text: 'Starting', rank: 1},
    INITIALIZING: {type: 'pending', text: 'Starting', rank: 1},
    RESUMING: {type: 'pending', text: 'Starting', rank: 1},
    STOPPING: {type: 'pending', text: 'Stopping', rank: 1},
    ERROR: {type: 'error', text: 'Error', rank: 2},
    STOPPED: {type: 'stopped', text: 'Stopped', rank: 3},
}

export function desktopStatus(state?: string): {type: StatusIndicatorProps.Type, text: string, rank: number} {
    const known = DESKTOP_STATUS[state ?? '']
    if (known) return known
    const word = (state ?? '').toLowerCase().replace(/_/g, ' ')
    return {type: 'pending', text: word ? word[0].toUpperCase() + word.slice(1) : 'Unknown', rank: 2}
}
