import React from "react";
import {Button} from "../../ui";
import "./hpc.css";

/** A phone's action bar for the picked card: pinned to the bottom of the screen, so the action is under
 * the thumb wherever the card sits in a long list, instead of in the toolbar at the top. */
/** label: the picked job, left out while the job's own panel (which names it) is open. */
export function JobSelectionBar({label, actionLabel, onAction, onClear}: {label?: string, actionLabel: string, onAction: () => void, onClear: () => void}) {
    return <>
        {/* room under the last card, so the bar never covers it */}
        <div className="hpc-selection-bar__spacer" aria-hidden="true"/>
        <div className="hpc-selection-bar" role="region" aria-label="Selected job">
            {label ? <span className="hpc-selection-bar__label mono">{label}</span> : <span className="hpc-selection-bar__label"/>}
            <Button variant="normal" onClick={() => onClear()}>Clear</Button>
            <Button className="ui-btn--danger" onClick={() => onAction()}>{actionLabel}</Button>
        </div>
    </>
}
