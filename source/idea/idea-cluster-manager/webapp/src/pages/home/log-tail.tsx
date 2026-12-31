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

import {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import React, {Component, RefObject} from "react";
import {withRouter} from "../../navigation/navigation-utils";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import "./log-tail.css";
import {AnsiSegment, ansiSegments} from "./ansi";
import {Button, Checkbox, StatusIndicator} from "../../ui";
import type {StatusIndicatorProps} from "../../ui";


export interface IdeaLogTailProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface IdeaLogTailState {
    cwd: string
    logFile: string
    next_token: string
    autoScroll: boolean
    statusVisible: boolean
    statusType: StatusIndicatorProps.Type
    statusDescription: string

    pollingStatus: boolean
    emptyReceives: number
    fileIsEmpty: boolean
    /** the file is not there (any more): the page says so instead of showing an empty canvas */
    fileGone: boolean
    shownLines: number
    /** when the file was last read, in ms */
    updatedAt: number | null
    now: number
}

const MAX_LINE_COUNT = 1000
// what stays on screen, as the terminal's scrollback did
export const MAX_SHOWN_LINES = 10000
const MAX_EMPTY_RECEIVES = 10
const DEFAULT_POLLING_INTERVAL = 10000 // 10 seconds
const POLLING_INTERVAL = parseInt(process.env.REACT_APP_TAIL_POLLING_INTERVAL || '') || DEFAULT_POLLING_INTERVAL

/** What a failed read means for the person watching, and what they can do about it. */
export function describeTailFailure(error: {errorCode?: string, message?: string}): {type: StatusIndicatorProps.Type, text: string} {
    switch (error?.errorCode) {
        case 'TAIL_THROTTLE':
            return {type: 'warning', text: 'Too many live views are open. Close one if you have several. This one keeps trying.'}
        case 'FILE_NOT_FOUND':
            return {type: 'error', text: 'This file is gone or was moved. Go back to Files to find it.'}
        case 'NOT_A_TEXT_FILE':
            return /too large/i.test(error.message ?? '')
                ? {type: 'error', text: 'This file is too large to watch here. Download it from Files instead.'}
                : {type: 'error', text: "This isn't a text file, so it can't be shown here. Download it from Files instead."}
        case 'UNAUTHORIZED_ACCESS':
            return {type: 'error', text: 'You do not have access to this file. If you need it, ask its owner.'}
        default:
            return {type: 'error', text: `Could not read this file: ${error?.message ?? 'unknown error'}`}
    }
}

/** "3 s ago", "4 min ago", "2 h ago": how fresh the lines are, at a glance. */
export function updatedAgo(at: number, now: number): string {
    const seconds = Math.max(0, Math.floor((now - at) / 1000))
    if (seconds < 5) return 'just now'
    if (seconds < 60) return `${seconds} s ago`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes} min ago`
    return `${Math.floor(minutes / 60)} h ago`
}

export class IdeaLogTail extends Component<IdeaLogTailProps, IdeaLogTailState> {

    log: RefObject<HTMLPreElement | null>
    interval: any
    clock: any = null
    lines: AnsiSegment[][] = []
    // colour set on one line carries to the next, as it did in the terminal view
    ansi = {style: {}}

    constructor(props: IdeaLogTailProps) {
        super(props);
        this.log = React.createRef()
        this.interval = null
        this.state = {
            cwd: '',
            logFile: '',
            next_token: '',
            autoScroll: true,
            statusType: 'loading',
            statusDescription: '',
            // the first read is announced by the line under the file name
            statusVisible: false,
            pollingStatus: true,
            emptyReceives: 0,
            fileIsEmpty: false,
            fileGone: false,
            shownLines: 0,
            updatedAt: null,
            now: Date.now()
        }
    }

    startPolling() {
        if (this.interval != null) {
            return
        }
        this.interval = setInterval(() => {
            if (Utils.isEmpty(this.state.next_token)) {
                return
            }
            // "updated N s ago" shows the reads; a spinner on every one would only flicker
            this.setState({
                pollingStatus: true
            }, () => {
                AppContext.get().client().fileBrowser().tailFile({
                    next_token: this.state.next_token,
                    line_count: MAX_LINE_COUNT,
                    file: this.state.logFile
                }).then(result => {
                    const lines = result.lines!
                    lines.forEach(line => {
                        this.newLogEntry(line)
                    })
                    let emptyReceives = this.state.emptyReceives
                    if(lines.length === 0) {
                        emptyReceives = emptyReceives + 1
                    } else {
                        emptyReceives = 0
                    }
                    this.setState({
                        statusVisible: false,
                        fileGone: false,
                        updatedAt: Date.now(),
                        emptyReceives: emptyReceives,
                        fileIsEmpty: this.state.fileIsEmpty && lines.length === 0,
                        next_token: Utils.asString(result.next_token)
                    }, () => {
                        if(this.state.emptyReceives > MAX_EMPTY_RECEIVES) {
                            this.stopPolling()
                            this.setState({
                                statusVisible: true,
                                statusType: 'info',
                                statusDescription: 'Paused: no new lines for 2 minutes. Tick Auto-refresh to keep watching.'
                            })
                        }
                    })
                }).catch((error) => {
                    const failure = describeTailFailure(error)
                    this.setState({
                        fileGone: error?.errorCode === 'FILE_NOT_FOUND',
                        statusVisible: true,
                        statusType: failure.type,
                        statusDescription: failure.text,
                        emptyReceives: this.state.emptyReceives + 1
                    }, () => {
                        if(this.state.emptyReceives > MAX_EMPTY_RECEIVES) {
                            this.stopPolling()
                            this.setState({
                                statusVisible: true,
                                statusType: 'error',
                                statusDescription: `${failure.text} Stopped trying. Tick Auto-refresh to try again.`
                            })
                        }
                    })
                })
            })
        }, POLLING_INTERVAL)
    }

    stopPolling() {
        if (this.interval != null) {
            clearInterval(this.interval)
            this.interval = null
            this.setState({
                pollingStatus: false,
                emptyReceives: 0
            })
        }
    }

    newLogEntry = (line: string) => {
        // leading space is part of the log: a traceback without it is unreadable
        const segments = ansiSegments(line.trimEnd(), this.ansi)
        if (segments.length) segments[segments.length - 1].text = segments[segments.length - 1].text.trimEnd()
        this.lines.push(segments)
        if (this.lines.length > MAX_SHOWN_LINES) this.lines.splice(0, this.lines.length - MAX_SHOWN_LINES)
        const log = this.log.current
        // follow the end only when the reader is already there, so scrolling back to read is not undone
        const following = !log || log.scrollHeight - log.scrollTop - log.clientHeight < 24
        this.setState({shownLines: this.lines.length}, () => {
            if (following && this.log.current) this.log.current.scrollTop = this.log.current.scrollHeight
        })
    }

    componentDidMount() {

        Utils.hideLoadingAnimation()

        const file = Utils.asString(this.props.searchParams.get('file'))
        const cwd = Utils.asString(this.props.searchParams.get('cwd'))
        this.setState({
            'logFile': file,
            'cwd': cwd
        })

        this.loadEndOfFile(file)
        this.clock = setInterval(() => this.setState({now: Date.now()}), 1000)
    }

    /** The first read: the end of the file, and the position to poll from. */
    loadEndOfFile(file: string) {
        AppContext.get().client().fileBrowser().tailFile({
            line_count: MAX_LINE_COUNT,
            file: file
        }).then(result => {
            const lines = result.lines!
            lines.forEach(line => {
                this.newLogEntry(line)
            })
            this.setState({
                next_token: Utils.asString(result.next_token),
                updatedAt: Date.now(),
                statusVisible: false,
                fileIsEmpty: lines.length === 0,
                fileGone: false,
                pollingStatus: true
            }, () => {
                this.startPolling()
            })
        }).catch((error) => {
            const failure = describeTailFailure(error)
            // nothing is polling yet, so the box must not claim otherwise; ticking it tries again
            this.setState({
                fileGone: error?.errorCode === 'FILE_NOT_FOUND',
                statusVisible: error?.errorCode !== 'FILE_NOT_FOUND',
                statusType: failure.type,
                statusDescription: failure.text,
                pollingStatus: false
            })
        })
    }

    destroy(): Promise<boolean>{
        return new Promise((resolve, _) => {
            this.stopPolling()
            resolve(true)
        })
    }

    componentWillUnmount() {
        clearInterval(this.clock)
        this.destroy().finally()
    }

    onAutoRefresh(checked: boolean) {
        this.setState({
            pollingStatus: checked
        }, () => {
            if (checked) {
                this.setState({statusVisible: false})
                if (Utils.isEmpty(this.state.next_token)) {
                    this.loadEndOfFile(this.state.logFile)
                } else {
                    this.startPolling()
                }
            } else {
                this.stopPolling()
            }
        })
    }

    backToFiles = () => {
        this.destroy().then(() => {
            let url = '/home/file-browser'
            if (Utils.isNotEmpty(this.state.cwd)) {
                url = `${url}?cwd=${encodeURIComponent(this.state.cwd)}`
            }
            this.props.navigate(url)
        })
    }

    render() {
        return <div className="idea-tail">
            <header className="idea-tail__header">
                <div className="idea-tail__title">
                    {/* the name on its own line, whole or cut at its end; the folder under it, quieter */}
                    <h1 className="idea-tail__file" title={this.state.logFile}>{this.state.logFile?.split('/').pop() || this.state.logFile}</h1>
                    {this.state.logFile?.includes('/') && <span className="idea-tail__dir">{this.state.logFile.slice(0, this.state.logFile.lastIndexOf('/')) || '/'}</span>}
                    <span className="idea-tail__meta">
                        {this.state.updatedAt == null
                            ? (this.state.statusType === 'loading' ? 'Reading the end of the file' : '')
                            : `Last ${this.state.shownLines.toLocaleString()} ${this.state.shownLines === 1 ? 'line' : 'lines'} \u00b7 updated ${updatedAgo(this.state.updatedAt, Math.max(this.state.now, this.state.updatedAt))}`}
                    </span>
                </div>
                <Checkbox checked={this.state.pollingStatus} onChange={event => this.onAutoRefresh(event.detail.checked)}>Auto-refresh</Checkbox>
                {!this.state.fileGone && <Button onClick={this.backToFiles} iconName="angle-left">Back to Files</Button>}
                <div className="idea-tail__status" aria-live="polite">
                    {this.state.fileIsEmpty && <StatusIndicator type="info">This file is empty. New lines will appear here.</StatusIndicator>}
                    {this.state.statusVisible && !this.state.fileGone && <StatusIndicator type={this.state.statusType}>{this.state.statusDescription}</StatusIndicator>}
                </div>
            </header>
            {this.state.fileGone ? <div className="idea-tail__gone" role="alert">
                <p>This file is gone or was moved.</p>
                <Button variant="primary" onClick={this.backToFiles} iconName="angle-left">Back to Files</Button>
            </div> :
            // Enter adds a blank line, a mark to find your place once new lines arrive.
            <pre ref={this.log} className="idea-tail__lines" role="log" aria-label={`End of ${this.state.logFile}`} tabIndex={0}
                 data-lines={this.state.shownLines}
                 onKeyDown={event => {
                     if (event.key === 'Enter') this.newLogEntry('')
                 }}>{this.lines.map((segments, index) => <React.Fragment key={index}>
                     {index > 0 && '\n'}
                     {segments.map((segment, part) => segment.className ? <span key={part} className={segment.className}>{segment.text}</span> : segment.text)}
                 </React.Fragment>)}</pre>}
        </div>
    }

}

export default withRouter(IdeaLogTail)
