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

import React, {useContext, useId, useRef} from "react";
import {Button, ButtonDropdown, cx, SpaceBetween, usePhone} from "../../ui"
import {SplitPanelContext} from "../app-layout/shell-context";

export interface IdeaSplitPanelAction {
    id: string
    text: string
    onClick: () => void
    disabled?: boolean
}

export interface IdeaSplitPanelProps {
    title: string
    description?: string
    children: React.ReactNode
    primaryAction?: IdeaSplitPanelAction
    secondaryActions?: IdeaSplitPanelAction[]
    /** kept for callers; the panel has one position (docked under the page), so there is nothing to prefer */
    hidePreferencesButton?: boolean
}

const MIN_SIZE = 160
const KEY_STEP = 32

/**
 * Detail panel docked under the page content. The layout owns whether it is open and how tall it
 * is (IdeaAppLayout splitPanelOpen / onSplitPanelToggle); outside a layout it is simply open.
 */
function IdeaSplitPanel(props: IdeaSplitPanelProps) {
    const frame = useContext(SplitPanelContext)
    const open = frame?.open ?? true
    const size = frame?.size
    const body = useRef<HTMLDivElement>(null)
    // a panel nobody has resized yet fits its content: drags and keys start from the height it has now
    const current = () => size ?? body.current?.offsetHeight ?? 0
    const bodyId = useId()
    const titleId = useId()
    const drag = useRef<{y: number; size: number} | null>(null)
    const resize = (next: number) => frame?.onResize(Math.round(Math.max(MIN_SIZE, Math.min(window.innerHeight * 0.8, next))))

    const secondary = props.secondaryActions ?? []
    const phone = usePhone()
    return (
        <section className="idea-split" aria-labelledby={titleId}>
            {open && frame && <div className="idea-split__resize" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label="Resize panel"
                                   aria-valuenow={Math.round(current())} aria-valuemin={MIN_SIZE} aria-controls={bodyId}
                                   onPointerDown={event => {
                                       drag.current = {y: event.clientY, size: current()}
                                       event.currentTarget.setPointerCapture?.(event.pointerId)
                                   }}
                                   onPointerMove={event => drag.current && resize(drag.current.size + drag.current.y - event.clientY)}
                                   onPointerUp={() => { drag.current = null }}
                                   onPointerCancel={() => { drag.current = null }}
                                   onKeyDown={event => {
                                       if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                                       event.preventDefault()
                                       resize(current() + (event.key === 'ArrowUp' ? KEY_STEP : -KEY_STEP))
                                   }}/>}
            <div className="idea-split__header">
                <div className="idea-split__heading">
                    <h2 id={titleId} className="idea-split__title">{props.title}</h2>
                    {open && props.description && <p className="idea-split__description">{props.description}</p>}
                </div>
                <SpaceBetween direction="horizontal" size="xs" alignItems="center">
                    {open && secondary.length > 0 && <ButtonDropdown
                        items={secondary.map(action => ({id: action.id, text: action.text, disabled: action.disabled}))}
                        onItemClick={event => secondary.find(action => action.id === event.detail.id)?.onClick()}>Actions</ButtonDropdown>}
                    {open && props.primaryAction &&
                        <Button variant="normal" disabled={props.primaryAction.disabled}
                                onClick={() => props.primaryAction?.onClick?.()}>{props.primaryAction.text}</Button>}
                    {/* a phone sheet covers the page: it closes with a word, not a chevron */}
                    {frame && (phone && open ? <Button variant="normal" ariaExpanded={open} ariaControls={bodyId} onClick={() => frame.onToggle(false)}>Close</Button>
                        : <Button variant="icon" iconName={open ? 'angle-down' : 'angle-up'} ariaLabel={open ? 'Close panel' : 'Open panel'}
                                      ariaExpanded={open} ariaControls={bodyId} onClick={() => frame.onToggle(!open)}/>)}
                </SpaceBetween>
            </div>
            <div ref={body} id={bodyId} className={cx("idea-split__body", size != null && "idea-split__body--sized")} hidden={!open} style={frame && size != null ? {height: size} : undefined}>
                {open && props.children}
            </div>
        </section>
    )
}

export default IdeaSplitPanel
