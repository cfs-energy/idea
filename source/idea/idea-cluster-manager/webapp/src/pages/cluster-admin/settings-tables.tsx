import React, {useEffect, useRef, useState} from 'react';
import {Alert, Button, ColumnLayout, Container, FormField, Header, KeyValuePairs, Link, Select, SpaceBetween, StatusIndicator, Table, TimeInput, Toggle} from '../../ui';
import {AppContext} from '../../common';
import {SettingDefinition} from '../../client/data-model';
import {saveFailure, savedNotice, settingAnchor, settingValue} from './catalog-settings-section';

export const SCHEDULE_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
export const SCHEDULE_LABELS: Record<string, string> = {NO_SCHEDULE: 'No schedule', WORKING_HOURS: 'Working hours', STOP_ON_IDLE: 'Stop on idle', START_ALL_DAY: 'Run all day', CUSTOM_SCHEDULE: 'Custom hours'};
// events in the order a desktop lives through them, then the jobs' two
const LIFECYCLE = ['provisioning', 'creating', 'initializing', 'ready', 'stopping', 'stopped', 'resuming', 'cleanup_warning', 'deleting', 'deleted', 'error', 'job_started', 'job_completed'];
export const lifecycleRank = (path: string) => {const rank = LIFECYCLE.indexOf(/notifications\.([^.]+)\./.exec(path)?.[1] ?? ''); return rank < 0 ? LIFECYCLE.length : rank;};
/** The part of a template id that differs between rows: "virtual-desktop-controller.session-ready" under its siblings reads "ready". */
export function templateSuffix(name: string, siblings: string[]): string {
    const others = siblings.filter(Boolean);
    if (others.length < 2) return name;
    let common = others.reduce((prefix, other) => {let i = 0; while (i < prefix.length && prefix[i] === other[i]) i++; return prefix.slice(0, i);});
    common = common.slice(0, Math.max(common.lastIndexOf('.'), common.lastIndexOf('-')) + 1);
    return name.startsWith(common) && name.length > common.length ? name.slice(common.length) : name;
}
const validRange = (start: string, stop: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(start) && /^([01]\d|2[0-3]):[0-5]\d$/.test(stop) && start < stop;

/**
 * The settings a save writes: only working hours and days that differ from the saved values. A day the
 * administrator never set stays unset, and a concurrent edit to another day is not overwritten.
 */
export function desktopSchedulePatch(saved: any, draft: any): {patch?: any; error?: string} {
    const hours = draft.working_hours ?? {};
    if (!validRange(hours.start_up_time, hours.shut_down_time)) return {error: 'Working hours require HH:mm times with start before stop on the same day.'};
    const session: any = {};
    const savedHours = saved.working_hours ?? {};
    if (hours.start_up_time !== savedHours.start_up_time || hours.shut_down_time !== savedHours.shut_down_time) session.working_hours = {start_up_time: hours.start_up_time, shut_down_time: hours.shut_down_time};
    const schedule: Record<string, any> = {};
    for (const day of SCHEDULE_DAYS) {
        const row = draft.schedule?.[day];
        if (!row) continue;
        if (!(row.type in SCHEDULE_LABELS)) return {error: `${day}: choose a schedule.`};
        if (row.type === 'CUSTOM_SCHEDULE' && !validRange(row.start_up_time, row.shut_down_time)) return {error: `${day}: custom hours require both HH:mm times with start before stop on the same day.`};
        const next = {type: row.type, start_up_time: row.type === 'CUSTOM_SCHEDULE' ? row.start_up_time : null, shut_down_time: row.type === 'CUSTOM_SCHEDULE' ? row.shut_down_time : null};
        const before = saved.schedule?.[day];
        const same = before && before.type === next.type && (before.start_up_time ?? null) === next.start_up_time && (before.shut_down_time ?? null) === next.shut_down_time;
        if (!same) schedule[day] = next;
    }
    if (Object.keys(schedule).length) session.schedule = schedule;
    return Object.keys(session).length ? {patch: {dcv_session: session}} : {};
}

export function DesktopScheduleTable({values, moduleId, timezone, editing, editDisabled, onEdit, onEditingEnd, onSaved}: {
    values: any; moduleId: string; timezone?: string; editing: boolean; editDisabled: boolean;
    onEdit: () => void; onEditingEnd: () => void; onSaved: (patch: any) => void;
}) {
    const [draft, setDraft] = useState<any>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const errorRef = useRef<HTMLDivElement>(null);
    const session = editing ? draft : values.dcv_session ?? {};
    const hours = session.working_hours ?? {};
    useEffect(() => {if (editing) setDraft(structuredClone(values.dcv_session ?? {}));}, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {if (error) errorRef.current?.focus();}, [error]);
    const changeHours = (key: string, value: string) => setDraft((current: any) => ({...current, working_hours: {...current.working_hours, [key]: value}}));
    const changeDay = (day: string, patch: any) => setDraft((current: any) => ({...current, schedule: {...current.schedule, [day]: {...current.schedule?.[day], ...patch}}}));
    const save = async () => {
        if (busy) return;
        setError(''); setNotice('');
        const {patch, error: problem} = desktopSchedulePatch(values.dcv_session ?? {}, session);
        if (problem) {setError(problem); return;}
        if (!patch) {onEditingEnd(); setNotice('No changes to save.'); return;}
        setBusy(true);
        try {
            const result = await AppContext.get().client().clusterSettings().updateModuleSettings({module_id: moduleId, settings: patch});
            if (result.success === false) throw new Error('Desktop schedule was not saved.');
            onSaved(patch); onEditingEnd(); setNotice('Desktop schedule saved.');
        } catch (reason: any) {setError(reason.message ?? 'Desktop schedule could not be saved.');}
        finally {setBusy(false);}
    };
    const time = (day: string, key: string) => {
        const row = session.schedule?.[day] ?? {type: 'STOP_ON_IDLE'};
        const label = `${day[0].toUpperCase() + day.slice(1)} ${key === 'start_up_time' ? 'start' : 'stop'}`;
        return <div id={settingAnchor(`virtual-desktop-controller.dcv_session.schedule.${day}.${key}`)}>{editing && row.type === 'CUSTOM_SCHEDULE'
            ? <FormField label={label}><TimeInput ariaLabel={label} disabled={busy} format="hh:mm" value={row[key] ?? ''} onChange={event => changeDay(day, {[key]: event.detail.value})}/></FormField>
            : row.type === 'WORKING_HOURS' ? hours[key] || '—' : row.type === 'CUSTOM_SCHEDULE' ? row[key] || '—' : '—'}</div>;
    };
    // seven identical rows say one thing: show it once until a day differs or the schedule is being edited
    const dayText = (day: string) => {
        const row = session.schedule?.[day] ?? {type: 'STOP_ON_IDLE'};
        const span = row.type === 'WORKING_HOURS' ? [hours.start_up_time, hours.shut_down_time] : row.type === 'CUSTOM_SCHEDULE' ? [row.start_up_time, row.shut_down_time] : [];
        return [SCHEDULE_LABELS[row.type ?? 'STOP_ON_IDLE'] ?? row.type, span.length ? `${span[0] || '—'}–${span[1] || '—'}` : ''].filter(Boolean).join(' · ');
    };
    const sameEveryDay = !editing && new Set(SCHEDULE_DAYS.map(dayText)).size === 1;
    return <Container header={<Header variant="h2" actions={editing ? <SpaceBetween direction="horizontal" size="xs">
        <Button disabled={busy} onClick={() => {setDraft({}); setError(''); onEditingEnd();}}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={save}>Save</Button>
    </SpaceBetween> : <Button disabled={editDisabled} onClick={() => {setNotice(''); onEdit();}}>Edit</Button>}>Desktop schedule</Header>}><SpaceBetween size="m">
        {error && <div ref={errorRef} tabIndex={-1}><Alert type="error">{error}</Alert></div>}{notice && <Alert type="success">{notice}</Alert>}
        {editing ? <SpaceBetween direction="horizontal" size="m">{(['start_up_time', 'shut_down_time'] as const).map(key => <div key={key} id={settingAnchor(`virtual-desktop-controller.dcv_session.working_hours.${key}`)}><FormField label={`Working hours ${key === 'start_up_time' ? 'start' : 'stop'}`}>
            <TimeInput disabled={busy} format="hh:mm" value={hours[key] ?? ''} onChange={event => changeHours(key, event.detail.value)}/>
        </FormField></div>)}</SpaceBetween>
            // view mode uses the same label-over-value pairs as every other settings section
            : <KeyValuePairs columns={2} items={(['start_up_time', 'shut_down_time'] as const).map(key => ({
                label: <span id={settingAnchor(`virtual-desktop-controller.dcv_session.working_hours.${key}`)}>Working hours {key === 'start_up_time' ? 'start' : 'stop'}</span>,
                value: <span className="mono">{hours[key] || '—'}</span>}))}/>}
        <p className="admin-muted">Times use the cluster timezone, <span className="mono">{timezone ?? 'not set'}</span> (change it in <Link href="#/cluster/settings/appearance?key=cluster.timezone">Regional defaults</Link>).</p>
        {sameEveryDay ? <p className="settings-schedule-summary">
            {SCHEDULE_DAYS.flatMap(day => ['type', 'start_up_time', 'shut_down_time'].map(key => <span key={`${day}.${key}`} id={settingAnchor(`virtual-desktop-controller.dcv_session.schedule.${day}.${key}`)}/>))}
            Every day · {dayText(SCHEDULE_DAYS[0])}
        </p> : <Table variant="embedded" ariaLabels={{tableLabel: 'Desktop schedule'}} items={SCHEDULE_DAYS} trackBy={day => day} columnDefinitions={[
            {id: 'day', header: 'Day', cell: day => day[0].toUpperCase() + day.slice(1)},
            {id: 'schedule', header: 'Schedule', cell: day => <div id={settingAnchor(`virtual-desktop-controller.dcv_session.schedule.${day}.type`)}>{editing ? <Select ariaLabel={`${day} schedule`} disabled={busy}
                selectedOption={{value: session.schedule?.[day]?.type ?? 'STOP_ON_IDLE', label: SCHEDULE_LABELS[session.schedule?.[day]?.type ?? 'STOP_ON_IDLE']}}
                options={Object.entries(SCHEDULE_LABELS).map(([value, label]) => ({value, label}))} onChange={event => changeDay(day, {type: event.detail.selectedOption.value, start_up_time: null, shut_down_time: null})}/>
                : SCHEDULE_LABELS[session.schedule?.[day]?.type ?? 'STOP_ON_IDLE']}</div>},
            {id: 'start', header: 'Start', cell: day => time(day, 'start_up_time')}, {id: 'stop', header: 'Stop', cell: day => time(day, 'shut_down_time')},
        ]}/>}
    </SpaceBetween></Container>;
}

export function NotificationsTable({settings, values, moduleId, editing, editDisabled, onEdit, onEditingEnd, onSaved}: {
    settings: SettingDefinition[]; values: Record<string, any>; moduleId: (module: string) => string;
    editing: boolean; editDisabled: boolean; onEdit: () => void; onEditingEnd: () => void; onSaved: (module: string, patch: Record<string, any>) => void;
}) {
    const [draft, setDraft] = useState<Record<string, any>>({});
    const [templateTitles, setTemplateTitles] = useState<Record<string, string>>({});
    const templates = Object.keys(templateTitles);
    const [loaded, setLoaded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const errorRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                const titles: Record<string, string> = {}; let cursor: string | undefined;
                do {
                    const result = await AppContext.get().client().emailTemplates().listEmailTemplates({paginator: {page_size: 100, cursor}});
                    (result.listing ?? []).filter(item => item.name).forEach(item => {titles[item.name!] = item.title || item.name!;}); cursor = result.paginator?.cursor;
                } while (cursor);
                if (!cancelled) {setTemplateTitles(titles); setLoaded(true);}
            } catch (reason: any) {if (!cancelled) setError(`Email templates could not be loaded: ${reason.message}. Reload to retry.`);}
        })();
        return () => {cancelled = true;};
    }, []);
    useEffect(() => {if (!editing) setDraft({});}, [editing]);
    useEffect(() => {if (error) errorRef.current?.focus();}, [error]);
    const value = (setting: SettingDefinition) => setting.key in draft ? draft[setting.key] : settingValue(values[setting.module], setting.path);
    const switches = settings.filter(setting => ['notifications.email.enabled', 'notifications.enabled'].includes(setting.path));
    const rows = settings.filter(setting => setting.path.endsWith('.email_template') && !setting.path.includes('stopped_session_cleanup'))
        .sort((a, b) => lifecycleRank(a.path) - lifecycleRank(b.path));
    const cleanup = settings.find(setting => setting.path === 'dcv_session.stopped_session_cleanup.email_template');
    const enabledSetting = (row: SettingDefinition) => settings.find(setting => setting.module === row.module && setting.path === row.path.replace(/email_template$/, 'enabled'));
    const master = (module: string) => switches.find(setting => setting.module === module);
    const enabled = (row: SettingDefinition) => {const setting = enabledSetting(row) ?? master('scheduler'); return setting ? value(setting) === true : false;};
    const change = (setting: SettingDefinition, next: any) => {setDraft(current => ({...current, [setting.key]: next})); setNotice('');};
    const missing = (setting: SettingDefinition) => loaded && !!value(setting) && !templates.includes(value(setting));
    const unknown = (setting: SettingDefinition) => missing(setting) ? `Template ${value(setting)} does not exist. Choose an existing template or create it in Email templates.` : undefined;
    // the name is the link to the template's editor; under it the part of the template id that differs from its neighbours (full id on hover)
    const templateLink = (setting: SettingDefinition, name: string, group: SettingDefinition[] = [setting], unsetText = 'No template set') => {
        const siblingIds = group.map(row => String(value(row) ?? ''));
        return <span className="notif-template" id={settingAnchor(setting.key)}>
        {templateTitles[value(setting)]
            ? <Link href={`#/cluster/settings/email?operation=email-templates&template=${encodeURIComponent(value(setting))}`}>{name}</Link> : <span>{name}</span>}
        {value(setting) ? <span className="mono notif-template__id" title={value(setting)}>{templateSuffix(value(setting), siblingIds)}</span> : <span className="admin-muted notif-template__id">{unsetText}</span>}
        {missing(setting) && <span className="notif-missing">Template not found</span>}
    </span>;};
    const templateSelect = (setting: SettingDefinition, labelled = false) => <div id={settingAnchor(setting.key)}>
        <FormField label={labelled ? setting.label : undefined} errorText={unknown(setting)}><Select disabled={busy || !loaded} ariaLabel={setting.label} selectedOption={value(setting) ? {value: value(setting), label: value(setting)} : null}
            options={templates.map(name => ({value: name, label: name}))} onChange={event => change(setting, event.detail.selectedOption.value)}/></FormField></div>;
    const save = async () => {
        if (busy) return;
        setError(''); setNotice('');
        // only rows this edit changed are checked, so one toggle is never refused for another row's template
        const changed = (setting?: SettingDefinition) => !!setting && setting.key in draft && draft[setting.key] !== settingValue(values[setting.module], setting.path);
        const touched = (row: SettingDefinition) => changed(row) || changed(enabledSetting(row));
        for (const row of [...rows, ...(cleanup ? [cleanup] : [])].filter(touched)) {
            const required = row === cleanup ? settingValue(values[row.module], 'dcv_session.stopped_session_cleanup.enabled') === true : enabled(row);
            if ((required || value(row)) && (!loaded || !templates.includes(value(row)))) {setError(`${row.label}: choose an existing email template before saving.`); return;}
        }
        const modules = Array.from(new Set(settings.filter(setting => setting.key in draft).map(setting => setting.module)));
        const emailMaster = master('cluster-manager');
        if (emailMaster && draft[emailMaster.key] === true) modules.sort((a, b) => Number(a === 'cluster-manager') - Number(b === 'cluster-manager'));
        setBusy(true);
        const saved: string[] = [];
        for (const module of modules) {
            const patch: Record<string, any> = {}; const flat: Record<string, any> = {};
            settings.filter(setting => setting.module === module && setting.key in draft).forEach(setting => {
                const parts = setting.path.split('.'); const leaf = parts.pop()!;
                parts.reduce((node, part) => node[part] ??= {}, patch)[leaf] = draft[setting.key]; flat[setting.path] = draft[setting.key];
            });
            try {
                const result = await AppContext.get().client().clusterSettings().updateModuleSettings({module_id: moduleId(module), settings: patch});
                if (result.success === false) throw new Error('Settings were not saved.');
                saved.push(module); onSaved(module, flat);
                setDraft(current => Object.fromEntries(Object.entries(current).filter(([key]) => !settings.some(setting => setting.module === module && setting.key === key))));
            } catch (reason: any) {
                setError(saveFailure(saved, module, `${reason.message}.`)); setBusy(false); return;
            }
        }
        setBusy(false); setNotice(savedNotice(saved)); onEditingEnd();
    };
    const delivery = (row: SettingDefinition) => {
        const setting = enabledSetting(row);
        if (!setting) return <span className="admin-muted">Follows Job notifications</span>;
        return <div id={settingAnchor(setting.key)}>{editing ? <Toggle ariaLabel={setting.label} disabled={busy} checked={value(setting) === true} onChange={event => change(setting, event.detail.checked)}>{value(setting) ? 'On' : 'Off'}</Toggle>
            : value(setting) ? 'On' : <span className="admin-muted">Off</span>}</div>;
    };
    const eventName = (row: SettingDefinition) => enabledSetting(row)?.label ?? row.label.replace(/ email template$/, '');
    const services = [['Desktops', rows.filter(row => row.module !== 'scheduler')], ['Jobs', rows.filter(row => row.module === 'scheduler')]] as const;
    const missingCount = [...rows, ...(cleanup ? [cleanup] : [])].filter(missing).length;
    const emailSwitch = master('cluster-manager');
    const emailOn = !!emailSwitch && value(emailSwitch) === true;
    return <Container header={<Header variant="h2" actions={editing ? <SpaceBetween direction="horizontal" size="xs"><Button disabled={busy} onClick={() => {setDraft({}); setError(''); onEditingEnd();}}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={busy || !loaded || !Object.keys(draft).length} onClick={save}>Save</Button></SpaceBetween> : <Button disabled={editDisabled} onClick={onEdit}>Edit</Button>}
        description="Which events send an email, and the template each one uses.">Notifications</Header>}><SpaceBetween size="l">
        {error && <div ref={errorRef} tabIndex={-1}><Alert type="error">{error}</Alert></div>}{notice && <Alert type="success">{notice}</Alert>}
        {missingCount > 0 && <Alert type="warning" header={`${missingCount} ${missingCount === 1 ? 'event uses a template' : 'events use templates'} that ${missingCount === 1 ? 'does' : 'do'} not exist`}>
            These emails cannot be sent. Create the templates in Email templates, or choose existing ones with Edit.</Alert>}
        {emailOn && values.cluster?.ses?.enabled !== true && <Alert type="info">Email is not sent while Amazon SES delivery is off. Turn it on in Email delivery above.</Alert>}
        <ColumnLayout columns={2} variant={editing ? 'default' : 'text-grid'}>{switches.map(setting => <div key={setting.key} id={settingAnchor(setting.key)}>{editing
            ? <FormField label={setting.label}><Toggle ariaLabel={setting.label} disabled={busy} checked={value(setting) === true} onChange={event => change(setting, event.detail.checked)}/></FormField>
            : <KeyValuePairs columns={1} items={[{label: setting.label, value: value(setting) ? 'On' : 'Off'}]}/>}
            {!value(setting) && <p className="admin-muted">Off. Event settings are kept; notifications that follow this switch are not delivered.</p>}</div>)}</ColumnLayout>
        {services.filter(([, list]) => list.length).map(([service, list]) => <section key={service} className="notif-service" aria-label={`${service} notifications`}>
            <h3 className="notif-service__title">{service}</h3>
            <Table variant="embedded" ariaLabels={{tableLabel: `${service} notifications`}} items={list} trackBy="key" wrapLines={true}
                cardColumns={['event', 'delivery', ...(editing ? ['template'] : [])]}
                columnDefinitions={[
                    {id: 'event', header: 'Event', isRowHeader: true, cell: row => editing ? eventName(row) : templateLink(row, eventName(row), list)},
                    {id: 'delivery', header: 'Delivery', nowrap: true, cell: row => delivery(row)},
                    ...(editing ? [{id: 'template', header: 'Email template', cell: (row: SettingDefinition) => templateSelect(row)}] : []),
                ]}/>
        </section>)}
        {cleanup && <div className="notif-cleanup">{editing ? templateSelect(cleanup, true) : <div><div className="notif-label">Stopped desktop cleanup notice</div>{templateLink(cleanup, 'Stopped desktop cleanup', [cleanup], settingValue(values[cleanup.module], 'dcv_session.stopped_session_cleanup.enabled') === true ? 'No template set' : 'No template set. Not used while Stopped desktop cleanup is off.')}</div>}</div>}
    </SpaceBetween></Container>;
}
