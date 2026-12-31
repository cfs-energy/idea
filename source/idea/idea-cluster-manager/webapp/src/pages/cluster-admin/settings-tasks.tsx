/*
 * The settings landing's first panel: the few settings a helpdesk admin actually changes, each a plain switch or
 * number with one line saying what it does, saved in place. Everything else stays on the group pages.
 */
import React, {useEffect, useState} from 'react';
import {Button, Container, Input, Link, SpaceBetween, Textarea, Toggle} from '../../ui';
import {SettingDefinition} from '../../client/data-model';
import {AppContext} from '../../common';
import {EFFECT_LABELS, isHidden, isReadOnly, settingValue} from './catalog-settings-section';

const DESKTOPS = 'virtual-desktop-controller';
const PORTAL = 'cluster-manager';
const PERIODS: Record<string, string> = {wtd: 'this week', mtd: 'this month', qtd: 'this quarter', ytd: 'this year'};
/** 240 minutes reads "4 hours", 90 reads "90 minutes" */
export const minutesText = (minutes: number) => minutes >= 60 && minutes % 60 === 0
    ? `${minutes / 60} ${minutes === 60 ? 'hour' : 'hours'}` : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

interface TaskProps {
    catalog: SettingDefinition[];
    values: Record<string, any>;
    moduleId: (module: string) => string;
    onSaved: (module: string, patch: Record<string, any>) => void;
    /** an in-app link to a group page, optionally at one setting */
    link: (group: string, key?: string) => {href: string; onFollow: (event: any) => void};
}

async function write(moduleId: string, patch: Record<string, any>) {
    const nested: Record<string, any> = {};
    for (const [path, value] of Object.entries(patch)) {
        const parts = path.split('.'); const leaf = parts.pop()!;
        parts.reduce((node, part) => node[part] ??= {}, nested)[leaf] = value;
    }
    const result = await AppContext.get().client().clusterSettings().updateModuleSettings({module_id: moduleId, settings: nested});
    if (result.success === false) throw new Error('The setting was not saved.');
    return Object.values(result.effects ?? {}).filter(effect => effect !== 'runtime').map(effect => EFFECT_LABELS[effect] ?? effect);
}

/** one row: title and plain line on the left, the control on the right (under it on a phone), then the save result */
function Row({id, title, children, control, status, stack}: {id: string; title: string; children: React.ReactNode; control?: React.ReactNode; status?: React.ReactNode; stack?: boolean}) {
    // a switch stays beside its title at every width; a field or link drops under the text on a narrow panel
    return <li className={stack ? 'settings-task settings-task--stack' : 'settings-task'} id={id}>
        <div className="settings-task__text">
            <h3 className="settings-task__title" id={`${id}-title`}>{title}</h3>
            <div className="settings-task__line">{children}</div>
        </div>
        {control && <div className="settings-task__control">{control}</div>}
        <div className="settings-task__status" role="status">{status}</div>
    </li>;
}

type Save = (patch: Record<string, any>) => Promise<void>;
function useSave(module: string, {moduleId, onSaved}: Pick<TaskProps, 'moduleId' | 'onSaved'>) {
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<{ok: boolean; text: string} | null>(null);
    const save: Save = async patch => {
        setBusy(true); setResult(null);
        try {
            const effects = await write(moduleId(module), patch);
            onSaved(module, patch);
            setResult({ok: true, text: ['Saved.', ...effects.map(effect => `${effect}.`)].join(' ')});
        } catch (reason: any) {
            setResult({ok: false, text: `Not saved: ${reason?.message ?? 'the server refused the change.'}`});
        } finally {setBusy(false);}
    };
    const status = result && <span className={result.ok ? 'settings-task__saved' : 'admin-error'}>{result.text}</span>;
    return {busy, save, status};
}

function SwitchRow({setting, title, line, values, ...props}: TaskProps & {setting: SettingDefinition; title: string; line: React.ReactNode}) {
    const {busy, save, status} = useSave(setting.module, props);
    const on = settingValue(values[setting.module], setting.path) === true;
    const id = `task-${setting.key}`;
    return <Row id={id} title={title} status={status} control={<Toggle ariaLabel={title} checked={on} disabled={busy} onChange={event => void save({[setting.path]: event.detail.checked})}>
        <span className="ui-toggle__state">{on ? 'On' : 'Off'}</span>
    </Toggle>}>{line}</Row>;
}

function NumberRow({setting, title, line, unit, values, ...props}: TaskProps & {setting: SettingDefinition; title: string; line: React.ReactNode; unit: string}) {
    const {busy, save, status} = useSave(setting.module, props);
    const current = settingValue(values[setting.module], setting.path);
    const [draft, setDraft] = useState(current == null ? '' : String(current));
    useEffect(() => setDraft(current == null ? '' : String(current)), [current]);
    const valid = /^\d+$/.test(draft.trim());
    const changed = valid && Number(draft) !== current;
    const submit = () => {if (changed && !busy) void save({[setting.path]: Number(draft)});};
    const id = `task-${setting.key}`;
    return <Row id={id} title={title} stack status={draft.trim() && !valid ? <span className="admin-error">Enter a whole number, 0 or more.</span> : status}
        control={<div className="settings-task__number">
            <Input className="mono" type="number" inputMode="numeric" ariaLabel={title} value={draft} suffix={unit} disabled={busy} invalid={!!draft.trim() && !valid}
                onChange={event => setDraft(event.detail.value)} onKeyDown={event => {if (event.detail.key === 'Enter') submit();}}/>
            <Button disabled={!changed || busy} loading={busy} onClick={submit} ariaLabel={`Save ${title.toLowerCase()}`}>Save</Button>
        </div>}>{line}</Row>;
}

function MaintenanceRow({values, ...props}: TaskProps) {
    const {busy, save, status} = useSave(PORTAL, props);
    const saved = values[PORTAL]?.maintenance ?? {};
    const on = saved.enabled === true;
    const [composing, setComposing] = useState(false);
    const [message, setMessage] = useState('');
    const title = 'Maintenance notice';
    // all three keys are written together, as the Maintenance notice card does, so the banner never pairs a new state with an old message
    const turn = async (enabled: boolean, text: string) => {
        await save({'maintenance.enabled': enabled, 'maintenance.message': text.trim(), 'maintenance.ends_at': enabled ? '' : String(saved.ends_at ?? '')});
        setComposing(false);
    };
    return <Row id="task-maintenance" title={title} status={status}
        control={<Toggle ariaLabel={title} checked={on || composing} disabled={busy}
            onChange={event => {if (event.detail.checked) {setMessage(String(saved.message ?? '')); setComposing(true);} else if (composing) setComposing(false); else void turn(false, String(saved.message ?? ''));}}>
            {/* while the message is being written the notice is not on yet: the switch leads to the form, the form's button turns it on */}
            {!composing && <span className="ui-toggle__state">{on ? 'On' : 'Off'}</span>}
        </Toggle>}>
        {on ? <>Showing on every page{saved.message ? <>: <q>{saved.message}</q></> : '.'} New jobs are not accepted until you turn it off.</>
            : 'Puts a banner on every page and stops new jobs from being submitted, for planned downtime.'}
        {composing && <div className="settings-task__compose"><SpaceBetween size="s">
            <Textarea autoFocus ariaLabel="Message people see" rows={2} value={message} disabled={busy} placeholder="Jobs are paused for an upgrade until 18:00. Desktops keep running."
                onChange={event => setMessage(event.detail.value)}/>
            <SpaceBetween direction="horizontal" size="xs">
                <Button disabled={busy} onClick={() => setComposing(false)}>Cancel</Button>
                <Button loading={busy} disabled={!message.trim() || busy} onClick={() => void turn(true, message)}>Show notice</Button>
            </SpaceBetween>
        </SpaceBetween></div>}
    </Row>;
}

/** The common settings this admin may change, in the order an admin reaches for them; a setting they cannot see is left out. */
export default function SettingsTasks(props: TaskProps) {
    const {catalog, values, link} = props;
    const find = (key: string) => catalog.find(item => item.key === key && item.module in values && !isHidden(item) && !isReadOnly(item));
    const value = (key: string) => {const item = catalog.find(entry => entry.key === key && entry.module in values); return item ? settingValue(values[item.module], item.path) : undefined;};
    const sessions = find(`${DESKTOPS}.dcv_session.allowed_sessions_per_user`);
    const idle = find(`${DESKTOPS}.dcv_session.idle_autostop_delay`);
    const idleMax = Number(value(`${DESKTOPS}.dcv_session.idle_autostop_delay_max`));
    const budgets = find(`${DESKTOPS}.controller.enforce_project_budgets`);
    const bedrock = find(`${PORTAL}.bedrock.enabled`);
    const aiBudgets = find(`${PORTAL}.bedrock.budgets.enabled`);
    const email = find(`${PORTAL}.notifications.email.enabled`);
    const ticker = find(`${PORTAL}.web_portal.cost_ticker.enabled`);
    const maintenance = find(`${PORTAL}.maintenance.enabled`);
    const sesOn = value('cluster.ses.enabled') === true;
    const sender = value('cluster.ses.sender_email');
    const warnAt = value(`${PORTAL}.bedrock.budgets.warning_percent`);
    const rows = [
        maintenance && <MaintenanceRow key="maintenance" {...props}/>,
        sessions && <NumberRow key="sessions" {...props} setting={sessions} title="Desktops per person" unit="desktops"
            line="The most desktops one person can have at a time, running or stopped."/>,
        idle && <NumberRow key="idle" {...props} setting={idle} title="Stop idle desktops after" unit="minutes"
            line={<>A desktop nobody is connected to and that is barely working stops after this long, so it stops costing money.{' '}
                {Number.isFinite(idleMax) && idleMax > 0 ? `People can choose up to ${minutesText(idleMax)} for their own desktops.` : 'People cannot change this for their own desktops.'}</>}/>,
        budgets && <SwitchRow key="budgets" {...props} setting={budgets} title="Block desktops over budget"
            line="When a project has spent its budget, nobody can start a desktop for it."/>,
        aiBudgets && value(`${PORTAL}.bedrock.enabled`) === true && <SwitchRow key="ai-budgets" {...props} setting={aiBudgets} title="AI budget limits"
            line={value(`${PORTAL}.bedrock.budgets.action`) === 'warn'
                ? `Projects over their AI budget are warned${warnAt != null ? `, starting at ${warnAt}% of it` : ''}, but keep using AI.`
                : `Projects over their AI budget lose AI access${warnAt != null ? ` and are warned at ${warnAt}%` : ''}.`}/>,
        bedrock && value(`${PORTAL}.bedrock.enabled`) !== true && <Row key="ai" id="task-ai" title="AI access" stack control={<Link {...link('ai-access')}>Set up AI access</Link>}>
            Off. Nobody can use AI models through the portal.
        </Row>,
        email && <SwitchRow key="email" {...props} setting={email} title="Email notifications"
            line={sesOn ? <>People get email when their desktops or jobs need attention, sent from <span className="mono">{sender}</span>.</>
                : <>Nothing is sent until email delivery is set up. <Link {...link('email', 'cluster.ses.enabled')}>Set up email delivery</Link></>}/>,
        ticker && <SwitchRow key="ticker" {...props} setting={ticker} title="Spend in the header"
            line={`Shows each person what they have spent ${PERIODS[String(value(`${PORTAL}.web_portal.cost_ticker.period`))] ?? 'this month'} at the top of every page.`}/>,
    ].filter(Boolean);
    if (!rows.length) return null;
    return <section aria-labelledby="settings-tasks-heading" className="settings-tasks">
        <h2 className="settings-index__heading" id="settings-tasks-heading">Common settings</h2>
        <p className="settings-index__lead">The settings people change most. A change applies as soon as it is saved.</p>
        <Container disableContentPaddings><ul className="settings-tasks__list">{rows}</ul></Container>
    </section>;
}
