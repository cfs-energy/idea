// A read-only, collapsible view of a broker payload. Native <details> gives the keyboard and screen
// reader behaviour for free; enough for the two admin views that show raw broker JSON.
import React, {useState} from "react";

// as the old viewer's collapseStringsAfterLength: long strings show their start until opened
export const COLLAPSE_AFTER = 45

function LongString({value}: {value: string}) {
    const [open, setOpen] = useState(false)
    const text = JSON.stringify(value)
    return <button type="button" className="vd-json__value vd-json__value--string vd-json__more" aria-expanded={open}
        onClick={() => setOpen(!open)}>{open ? text : `${JSON.stringify(value.slice(0, COLLAPSE_AFTER)).slice(0, -1)}…"`}</button>
}

function Entry({label, value, depth}: {label?: string, value: unknown, depth: number}) {
    const key = label !== undefined && <span className="vd-json__key">{label}</span>
    if (value !== null && typeof value === 'object') {
        const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const) : Object.entries(value)
        const summary = Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`
        return <details className="vd-json__node" open={depth < 3}>
            <summary>{key}<span className="vd-json__count">{summary}</span></summary>
            <ul>{entries.map(([k, v]) => <li key={k}><Entry label={k} value={v} depth={depth + 1}/></li>)}</ul>
        </details>
    }
    const kind = value === null ? 'null' : typeof value
    if (typeof value === 'string' && value.length > COLLAPSE_AFTER) return <span className="vd-json__leaf">{key}<LongString value={value}/></span>
    return <span className="vd-json__leaf">{key}<span className={`vd-json__value vd-json__value--${kind}`}>{JSON.stringify(value) ?? String(value)}</span></span>
}

export default function JsonTree(props: {value: unknown, ariaLabel?: string}) {
    return <div className="vd-json mono" role="group" aria-label={props.ariaLabel}>
        <Entry value={props.value} depth={0}/>
    </div>
}
