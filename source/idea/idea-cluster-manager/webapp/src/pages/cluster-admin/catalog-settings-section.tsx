import React, {useEffect, useState} from 'react';
import {Alert, Button, ColumnLayout, Container, FormField, Header, Icon, Input, KeyValuePairs, Link, Select, SpaceBetween, Textarea, Toggle, ExpandableSection, Modal, Table, sentenceCase, usePhone} from '../../ui';
import {SettingDefinition} from '../../client/data-model';
import {AppContext} from '../../common';
import Utils from '../../common/utils';
import './catalog-settings.css';

export const EFFECT_LABELS: Record<string, string> = {
    restart: 'Applies after restart',
    deployment: 'Applies on next upgrade',
    bootstrap: 'Applies after the next cluster bootstrap',
};
const MODULE_TITLES: Record<string, string> = {
    'global-settings': 'Global', cluster: 'Cluster', 'cluster-manager': 'Portal', 'virtual-desktop-controller': 'Desktops', scheduler: 'Jobs',
    'shared-storage': 'Storage', 'identity-provider': 'Sign-in', 'directory-service': 'Directory', analytics: 'Analytics', metrics: 'Metrics', 'bastion-host': 'Bastion',
};
export const moduleTitle = (module: string) => MODULE_TITLES[module] ?? module;
const savedList = (saved: string[]) => saved.map(moduleTitle).join(', ');
export const savedNotice = (saved: string[]) => saved.length > 1 ? `Saved: ${savedList(saved)}.` : 'Saved.';
export const saveFailure = (saved: string[], module: string, reason: string) =>
    `${saved.length ? `Saved: ${savedList(saved)}. ` : 'Nothing was saved. '}${moduleTitle(module)} failed: ${reason} Remaining drafts are retained.`;
export const settingAnchor = (key: string) => `setting-${key}`;
// Enum values are config words ("stop_on_idle", "VIRTUAL"); people read "Stop on idle", "Virtual".
const ACRONYM = /^(MTD|YTD|AD|AMI|API|ARN|AWS|CPU|DCV|DNS|EBS|EC2|EFS|FSx|GPU|IAM|ID|IP|KMS|LDAP|NFS|NAT|OS|S3|SAML|SES|SMTP|SSH|SSL|SSO|TLS|URL|VPC)$/i;
const CHOICE_LABELS: Record<string, string> = {wtd: 'Week to date', mtd: 'Month to date', qtd: 'Quarter to date', ytd: 'Year to date', cloudwatch: 'CloudWatch', dogstatsd: 'DogStatsD', prometheus: 'Prometheus'};
export const choiceLabel = (choice: string) => {
    if (!choice) return 'None';
    if (CHOICE_LABELS[choice.toLowerCase()]) return CHOICE_LABELS[choice.toLowerCase()];
    // prose, camelCase, and names with digits or dots (t3.large, rhel8, us-east-1) stay as written
    if (/[a-z][A-Z]|\s|[\d./:]/.test(choice)) return choice;
    const words = choice.split(/[_-]+/).filter(Boolean).map(word => ACRONYM.test(word) ? word.toUpperCase().replace('FSX', 'FSx') : word.toLowerCase());
    return words.length ? words.join(' ').replace(/^[a-z]/, letter => letter.toUpperCase()) : choice;
};
// The section title already names the subject: "Amazon Bedrock enabled" under Amazon Bedrock reads "Enabled".
export const fieldLabel = (label: string, title: string) => {
    const rest = title && label.toLowerCase().startsWith(`${title.toLowerCase()} `) ? label.slice(title.length + 1).trim() : '';
    return rest ? rest[0].toUpperCase() + rest.slice(1) : label;
};
/** "Add compute node IAM policy ARN" for a list labelled "Compute node iam policy arns": one item, acronyms kept. */
export const addItemLabel = (label: string) => {
    const words = label.trim().split(/\s+/);
    const last = words.length - 1;
    if (/[^s]s$/i.test(words[last])) words[last] = words[last].slice(0, -1);
    return `Add ${words.map((word, index) => ACRONYM.test(word) || ACRONYM.test(word.replace(/s$/i, ''))
        ? word.replace(/s$/i, '') === word ? word.toUpperCase() : `${word.slice(0, -1).toUpperCase()}s`
        : index === 0 ? word.charAt(0).toLowerCase() + word.slice(1) : word).join(' ').replace(/FSX/g, 'FSx')}`;
};
/** A setting's value as plain text, for overviews: on/off, lists joined, enum words in sentence case. */
export const settingText = (setting: SettingDefinition, value: any): string | undefined => {
    if (value == null || value === '' || setting.value_type === 'secret') return undefined;
    if (setting.value_type === 'boolean') return value === true ? 'On' : 'Off';
    if (isWeekday(setting) && weekdayName(value)) return weekdayName(value);
    if (isOsSetting(setting)) return Utils.getOsTitle(String(value));
    if (Array.isArray(value)) return value.length ? value.join(', ') : undefined;
    return setting.value_type === 'enum' ? choiceLabel(String(value)) : String(value);
};
// the compute node OS reads and edits as the queue wizard offers it ("Amazon Linux 2023"), never as the raw "amazonlinux2023"
export const COMPUTE_OS = ['amazonlinux2023', 'rhel8', 'rhel9', 'rhel10', 'rocky8', 'rocky9', 'rocky10', 'ubuntu2204', 'ubuntu2404'];
const isOsSetting = (setting: SettingDefinition) => setting.key === 'scheduler.compute_node_os';
// a default permission profile names one from the profiles list
const isProfileSetting = (setting: SettingDefinition) => /^virtual-desktop-controller\.dcv_session\.default_profiles\./.test(setting.key);
// a weekday setting is stored as Python's weekday(): 0 is Monday
const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const isWeekday = (setting: SettingDefinition) => setting.value_type === 'integer' && /_weekday$/.test(setting.path);
export const weekdayName = (value: any) => WEEKDAY_NAMES[Number(value)];
export const settingValue = (values: any, path: string): any => path.split('.').reduce((value, part) => value?.[part], values);

// "Key=idea:BackupPlan,Value=idea-demo" reads "idea:BackupPlan = idea-demo"
const tagPair = (text: string) => /^Key=([^,]*),Value=(.*)$/.exec(text);
/** a list of resource tags: every item a Key=…,Value=… pair, or an empty list whose name says tags */
export const isTagList = (setting: SettingDefinition, value: any) => Array.isArray(value) && value.length > 0 ? value.every(item => tagPair(String(item))) : /(^|\.|_)tags$/.test(setting.path);

/** A list of ids (instance types) as chips, as the read view shows them: each removes on its own, new ones go in one
 *  field (several at once, split on commas or spaces), so ten values are one block instead of ten input rows. */
export function ChipsEditor({label, items, disabled, onChange}: {label: string; items: string[]; disabled: boolean; onChange: (value: string[]) => void}) {
    const [entry, setEntry] = useState('');
    const add = () => {
        const next = entry.split(/[\s,]+/).map(item => item.trim()).filter(item => item && !items.includes(item));
        if (next.length) onChange([...items, ...Array.from(new Set(next))]);
        setEntry('');
    };
    return <div className="settings-list-editor">
        <ul className="ui-tokens" aria-label={label}>
            {items.map(item => <li key={item} className="ui-token mono">
                <span>{item}</span>
                <button type="button" className="ui-token__remove" disabled={disabled} aria-label={`Remove ${item}`} onClick={() => onChange(items.filter(current => current !== item))}><Icon name="close" size="small"/></button>
            </li>)}
        </ul>
        <div className="ui-list-row">
            <Input className="mono" disabled={disabled} ariaLabel={addItemLabel(label)} placeholder="Add, e.g. m7i.xlarge" value={entry}
                onChange={event => setEntry(event.detail.value)} onKeyDown={event => {if (event.detail.key === 'Enter') {event.preventDefault(); add();}}}/>
            <Button disabled={disabled || !entry.trim()} onClick={add}>Add</Button>
        </div>
    </div>;
}

// regions where Amazon SES sends mail; a saved region outside the list stays selectable
export const SES_REGIONS = ['us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'us-gov-west-1', 'ca-central-1', 'sa-east-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1', 'eu-south-1',
    'af-south-1', 'me-south-1', 'il-central-1', 'ap-south-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-southeast-1', 'ap-southeast-2'];
const DURATION_UNITS = [{seconds: 1, option: {value: 'seconds', label: 'seconds'}}, {seconds: 60, option: {value: 'minutes', label: 'minutes'}}, {seconds: 3600, option: {value: 'hours', label: 'hours'}}];
/** The largest unit that divides a duration evenly: 1800 is 30 minutes, 43200 is 12 hours, 90 stays seconds. */
export const durationUnit = (total: number | null) => total != null && total > 0 && total % 3600 === 0 ? 3600 : total != null && total > 0 && total % 60 === 0 ? 60 : 1;
function Editor({setting, value, disabled, onChange}: {setting: SettingDefinition; value: any; disabled: boolean; onChange: (value: any) => void}) {
    const label = setting.label;
    const [model, setModel] = useState('');
    const [modelError, setModelError] = useState('');
    const [remove, setRemove] = useState<string | null>(null);
    const [unitSeconds, setUnitSeconds] = useState<number | null>(null);
    if (setting.key === 'cluster-manager.bedrock.model_ids') {
        const models: string[] = Array.isArray(value) ? value : [];
        return <SpaceBetween size="m">
            <Alert type="info" header="Review model terms and pricing">Review <Link external href="https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html">model access and terms</Link> and <Link external href="https://aws.amazon.com/bedrock/pricing/">Amazon Bedrock pricing</Link> before adding a model.</Alert>
            <FormField label="Model ID" errorText={modelError} secondaryControl={<Button disabled={disabled} onClick={() => {
                const next = model.trim();
                if (!next || /\s/.test(next) || models.includes(next)) {setModelError(!next ? 'Enter a model id.' : 'Use a unique model ID without spaces.'); return;}
                onChange([...models, next]); setModel(''); setModelError('');
            }}>Add model</Button>}><Input disabled={disabled} value={model} placeholder="vendor.model-name" onChange={event => setModel(event.detail.value)}/></FormField>
            {!models.length ? <p className="admin-muted">No models approved yet. Add a model ID such as vendor.model-name.</p> : <Table variant="embedded" ariaLabels={{tableLabel: label}} items={models} wrapLines={true} trackBy={item => item} columnDefinitions={[
                {id: 'model', header: 'Model ID', cell: item => <span className="mono">{item}</span>},
                {id: 'remove', header: '', cell: item => <Button disabled={disabled} ariaLabel={`Remove ${item}`} onClick={() => setRemove(item)}>Remove</Button>},
            ]}/>}
            {remove !== null && <Modal visible={true} onDismiss={() => setRemove(null)} header="Remove model from catalog" footer={<SpaceBetween direction="horizontal" size="xs">
                <Button onClick={() => setRemove(null)}>Cancel</Button><Button variant="primary" onClick={() => {onChange(models.filter(item => item !== remove)); setRemove(null);}}>Remove model</Button>
            </SpaceBetween>}>Every project that lists {remove} loses access when this card is saved. Those projects retain the model reference, marked as unavailable.</Modal>}
        </SpaceBetween>;
    }
    if (setting.key === 'cluster.ses.region') {
        const current = typeof value === 'string' && value ? value : null;
        return <Select disabled={disabled} ariaLabel={label} selectedOption={current ? {value: current, label: current} : null}
            options={(current && !SES_REGIONS.includes(current) ? [current, ...SES_REGIONS] : SES_REGIONS).map(region => ({value: region, label: region}))}
            onChange={event => onChange(event.detail.selectedOption.value)}/>;
    }
    // a duration is edited in the unit the read view shows ("30 min"), and saved as seconds
    if (setting.value_type === 'integer' && /\(seconds\)$/.test(setting.label)) {
        const total = typeof value === 'number' && Number.isInteger(value) ? value : null;
        const unit = unitSeconds ?? durationUnit(total);
        const shown = total == null ? '' : String(total / unit);
        return <div className="settings-duration">
            <Input className="mono" disabled={disabled} ariaLabel={label.replace(/\s*\(seconds\)$/, '')} type="number" value={shown}
                onChange={event => {const next = Number(event.detail.value); onChange(event.detail.value === '' || !Number.isFinite(next) ? null : Math.round(next * unit));}}/>
            <Select disabled={disabled} ariaLabel={`${label.replace(/\s*\(seconds\)$/, '')} unit`} selectedOption={DURATION_UNITS.find(item => item.seconds === unit)!.option}
                options={DURATION_UNITS.map(item => item.option)}
                onChange={event => {const next = DURATION_UNITS.find(item => item.option.value === event.detail.selectedOption.value)!.seconds; setUnitSeconds(next); if (total != null) onChange(total);}}/>
        </div>;
    }
    if (isWeekday(setting)) return <Select disabled={disabled} ariaLabel={label} selectedOption={weekdayName(value) ? {value: String(value), label: weekdayName(value)} : null}
        options={WEEKDAY_NAMES.map((name, day) => ({value: String(day), label: name}))} onChange={event => onChange(Number(event.detail.selectedOption.value))}/>;
    if (isOsSetting(setting)) return <Select disabled={disabled} ariaLabel={label} selectedOption={value ? {value: String(value), label: Utils.getOsTitle(String(value))} : null}
        options={(COMPUTE_OS.includes(String(value)) || !value ? COMPUTE_OS : [String(value), ...COMPUTE_OS]).map(os => ({value: os, label: Utils.getOsTitle(os)}))} onChange={event => onChange(event.detail.selectedOption.value)}/>;
    if (setting.value_type === 'boolean') return <Toggle ariaLabel={label} disabled={disabled} checked={value === true} onChange={event => onChange(event.detail.checked)}>
        <span className="ui-toggle__state">{value === true ? 'On' : 'Off'}</span>
    </Toggle>;
    if (setting.value_type === 'enum') return <Select disabled={disabled} ariaLabel={label} selectedOption={value == null ? null : {value, label: choiceLabel(value)}}
        options={(setting.choices ?? []).map(choice => ({value: choice, label: choiceLabel(choice)}))} onChange={event => onChange(event.detail.selectedOption.value)}/>;
    if (setting.value_type === 'list' && isTagList(setting, value)) {
        const items: string[] = Array.isArray(value) ? value : [];
        // "Key=idea:BackupPlan,Value=idea-demo" edits as two fields, Key and Value, never as one string to get right by hand
        const pair = (item: string) => {const match = tagPair(item); return match ? [match[1], match[2]] : ['', ''];};
        const set = (index: number, key: string, tag: string) => onChange(items.map((current, offset) => offset === index ? `Key=${key},Value=${tag}` : current));
        return <div className="settings-list-editor">
            {items.map((item, index) => {const [key, tag] = pair(item); return <div key={index} className="ui-list-row settings-tag-row">
                <Input className="mono" disabled={disabled} ariaLabel={`Tag ${index + 1} key`} placeholder="Key" value={key} onChange={event => set(index, event.detail.value, tag)}/>
                <Input className="mono" disabled={disabled} ariaLabel={`Tag ${index + 1} value`} placeholder="Value" value={tag} onChange={event => set(index, key, event.detail.value)}/>
                <Button variant="icon" iconName="close" disabled={disabled} ariaLabel={`Remove tag ${key || index + 1}`} onClick={() => onChange(items.filter((_, offset) => offset !== index))}/>
            </div>;})}
            <div><Button disabled={disabled} iconName="add-plus" onClick={() => onChange([...items, 'Key=,Value='])}>Add tag</Button></div>
        </div>;
    }
    if (setting.value_type === 'list' && Array.isArray(value) && value.length > 3 && value.every(item => isIdentifier(String(item)))) return <ChipsEditor label={label} items={value.map(String)} disabled={disabled} onChange={onChange}/>;
    if (setting.value_type === 'list') {
        const items: string[] = Array.isArray(value) ? value : [];
        // one row per item: the value, then a 44px remove beside it (never a full Remove button wrapped under each input)
        return <div className="settings-list-editor">
            {items.map((item, index) => <div key={index} className="ui-list-row">
                <Input className={isIdentifier(item) || !item ? 'mono' : undefined} disabled={disabled} ariaLabel={`${label} ${index + 1}`} value={item}
                    onChange={event => onChange(items.map((current, offset) => offset === index ? event.detail.value : current))}/>
                <Button variant="icon" iconName="close" disabled={disabled} ariaLabel={`Remove ${item || `${label} ${index + 1}`}`} onClick={() => onChange(items.filter((_, offset) => offset !== index))}/>
            </div>)}
            <div><Button disabled={disabled} iconName="add-plus" onClick={() => onChange([...items, ''])}>{addItemLabel(label)}</Button></div>
        </div>;
    }
    // a long string (mount options, a policy) wraps in a two-line box instead of scrolling inside one line
    if (setting.value_type === 'string' && typeof value === 'string' && value.length > 60) return <span className="settings-long">
        <Textarea disabled={disabled} ariaLabel={label} rows={Math.max(3, Math.ceil(value.length / 36))} value={value} onChange={event => onChange(event.detail.value)}/>
    </span>;
    return <SpaceBetween size="xs">
        <Input className={['integer', 'number'].includes(setting.value_type) || (value != null && isIdentifier(String(value))) || /schedule_expression$/.test(setting.path) ? 'mono' : undefined}
            disabled={disabled} ariaLabel={label} type={['integer', 'number'].includes(setting.value_type) ? 'number' : 'text'} value={value == null ? '' : String(value)}
            onChange={event => onChange(event.detail.value === '' && ['integer', 'number'].includes(setting.value_type) ? null : event.detail.value)}/>
        {setting.value_type === 'secret' && typeof value === 'string' && value.startsWith('arn:') && <Link external
            href={`https://${value.startsWith('arn:aws-cn:') ? 'console.amazonaws.cn' : value.startsWith('arn:aws-us-gov:') ? 'console.amazonaws-us-gov.com' : 'console.aws.amazon.com'}/secretsmanager/secret?name=${encodeURIComponent(value)}&region=${encodeURIComponent(value.split(':')[3])}`}>Open secret</Link>}
    </SpaceBetween>;
}

// "Idle time before stop (minutes)" reads as a label "Idle time before stop" over the value "240 min"
const UNITS: Record<string, (value: string) => string> = {
    minutes: value => `${value} min`, seconds: value => `${value} s`, hours: value => `${value} h`, days: value => `${value} ${value === '1' ? 'day' : 'days'}`,
    // EBS sizes are binary gigabytes: the rest of the portal says GiB
    GB: value => `${value} GiB`, GiB: value => `${value} GiB`, 'MiB/s': value => `${value} MiB/s`, '%': value => `${value}%`, '% of budget': value => `${value}% of budget`,
    '× on-demand': value => `${value} × on-demand`,
};
/** A numeric label's unit, moved to the value: [label, unit text] or undefined. */
export const labelUnit = (setting: SettingDefinition): [string, (value: string) => string] | undefined => {
    if (!['integer', 'number'].includes(setting.value_type)) return undefined;
    const match = /^(.*\S)\s+\(([^()]+)\)$/.exec(setting.label);
    if (!match) return undefined;
    const unit = match[2];
    if (UNITS[unit]) return [match[1], UNITS[unit]];
    const rate = /^USD\/(.+)$/.exec(unit);
    if (rate) return [match[1], value => `$${value} / ${rate[1]}`];
    return undefined;
};
const number = (value: any) => typeof value === 'number' && Number.isInteger(value) && Math.abs(value) >= 1000 ? value.toLocaleString('en-US') : String(value);
const localeName = (value: string) => {
    try { return new Intl.DisplayNames(['en'], {type: 'language'}).of(value.replace('_', '-')); } catch { return undefined; }
};

// directory mapping keys name LDAP objects: "group_mapping" reads "Group mapping", "sssd" reads "SSSD"
const DIRECTORY_HEADINGS: Record<string, string> = {computers: 'Computers', group_mapping: 'Group mapping', groups: 'Groups', sssd: 'SSSD', sudoers: 'Sudoers', users: 'Users'};
// metrics: the provider alone, then where metrics go, then the health collectors
// (paths are relative to the module: "provider", "health.pbs.enabled", "prometheus.remote_write.url")
const metricsGroup = (setting: SettingDefinition) => {
    const path = setting.path.replace(/^metrics\./, '');
    return path.startsWith('health.') ? 'Health collectors' : path.startsWith('prometheus.') ? 'Prometheus' : '';
};
/** A subgroup heading: plain words, with a file system or rule name set as the identifier it is. */
const subgroupHeading = (name: string) => {
    const storage = /^fs:(.+)$/.exec(name); if (storage) return <>File system: <span className="mono">{storage[1]}</span></>;
    const rule = /^(Cluster|Desktop) backup rule: (.+)$/.exec(name);
    if (rule) return rule[2] === 'default' ? `Default ${rule[1].toLowerCase()} backup rule` : <>{rule[1]} backup rule <span className="mono">{rule[2]}</span></>;
    return name;
};

// one heading per thing configured, so two "SSL policy" or "Custom DNS name" fields never sit side by side unnamed
const loadBalancerGroup = (setting: SettingDefinition) => setting.path.startsWith('load_balancers.external_alb.waf.') ? 'Web application firewall'
    : setting.path.startsWith('load_balancers.external_alb.') ? 'External load balancer' : setting.path.startsWith('load_balancers.internal_alb.') ? 'Internal load balancer'
    : setting.path.startsWith('dcv_connection_gateway.') ? 'Desktop gateway certificate' : setting.path.startsWith('server.') ? 'Service TLS' : '';

// identifiers, hosts, paths and numbers read as data: "us-west-2", "operations-leads", "/apps", "10.0.0.0/16"
const isIdentifier = (text: string) => /^[\w.:/@-]+$/.test(text) && (/[\d./:@_]/.test(text) || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(text));
/** A comma list (mount options, no-proxy hosts) in mono that breaks only after a comma. */
const commaList = (text: string) => <span className="mono settings-list">{text.split(',').map((part, index) => <React.Fragment key={index}>{index > 0 && <>,<wbr/></>}<span className="settings-token">{part.trim()}</span></React.Fragment>)}</span>;
// AWS Backup's six-field cron: the common daily and weekly forms get a reading, anything else stays raw
const WEEKDAYS: Record<string, string> = {SUN: 'Sundays', MON: 'Mondays', TUE: 'Tuesdays', WED: 'Wednesdays', THU: 'Thursdays', FRI: 'Fridays', SAT: 'Saturdays'};
export const cronReading = (expression: string): string | undefined => {
    const fields = /^cron\((.+)\)$/.exec(expression.trim())?.[1].trim().split(/\s+/);
    if (fields?.length !== 6 || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) || fields[3] !== '*' || fields[5] !== '*') return undefined;
    const time = `${fields[1].padStart(2, '0')}:${fields[0].padStart(2, '0')} UTC`;
    if (fields[2] === '*' && fields[4] === '?') return `Daily at ${time}`;
    if (fields[2] === '?' && WEEKDAYS[fields[4].toUpperCase()]) return `${WEEKDAYS[fields[4].toUpperCase()]} at ${time}`;
    return undefined;
};
/** A duration's help names its default as the field shows it: "Default: 1800 seconds" beside a minutes field read as a mismatch. */
export const durationHelp = (text: string) => text.replace(/(\d+) seconds\b/g, (whole, value: string) => {
    const total = Number(value), unit = durationUnit(total);
    if (unit === 1) return whole;
    const amount = total / unit, word = unit === 3600 ? 'hour' : 'minute';
    return `${amount.toLocaleString('en-US')} ${word}${amount === 1 ? '' : 's'}`;
});
// "43200" seconds reads "12 h", "1800" reads "30 min"; odd values keep seconds
export const seconds = (value: number) => value >= 3600 && value % 3600 === 0 ? `${(value / 3600).toLocaleString('en-US')} h` : value >= 60 && value % 60 === 0 ? `${value / 60} min` : `${value.toLocaleString('en-US')} s`;

/** "80% of budget": the number reads as data, the words after it as words. */
export const unitValue = (text: string): React.ReactNode => {
    const share = /^(.*%)( of budget)$/.exec(text);
    return share ? <><span className="mono">{share[1]}</span>{share[2]}</> : <span className="mono">{text}</span>;
};

const displayValue = (setting: SettingDefinition, value: any): React.ReactNode => {
    // no column head over an empty list: the sentence says it
    if (setting.key === 'cluster-manager.bedrock.model_ids') return Array.isArray(value) && value.length ? <Table variant="embedded" ariaLabels={{tableLabel: setting.label}} wrapLines={true} items={value}
        columnDefinitions={[{id: 'model', header: 'Model ID', cell: item => <span className="mono">{item}</span>}]}/>
        : <span className="admin-muted">No models approved yet. Edit to add a model ID such as vendor.model-name.</span>;
    if (setting.value_type === 'boolean') return value === true ? 'On' : 'Off';
    if (Array.isArray(value)) {
        if (!value.length) return 'Not set';
        if (value.every(item => tagPair(String(item)))) return <span className="mono settings-list">{value.map((item, index) => {const [, key, tag] = tagPair(String(item))!; return <span key={index} className="settings-list__item">{key} = {tag}</span>;})}</span>;
        // ids (instance families, subnets) read as chips: each whole, wrapping between chips, never inside one
        return value.every(item => isIdentifier(String(item))) ? <span className="settings-chips">{value.map((item, index) => <span key={index} className="settings-chip mono">{String(item)}</span>)}</span> : value.join(', ');
    }
    if (value == null || value === '') return 'Not set';
    if (/(^|\.)(mount_options|no_proxy)$/.test(setting.path)) return commaList(String(value));
    if (/schedule_expression$/.test(setting.path)) {const reading = cronReading(String(value)); return <><span className="mono">{String(value)}</span>{reading && <span className="settings-reading"> {reading}</span>}</>;}
    if (/\(seconds\)$/.test(setting.label) && typeof value === 'number' && Number.isInteger(value)) return <span className="mono">{seconds(value)}</span>;
    if (setting.value_type === 'enum') return choiceLabel(String(value));
    if (isWeekday(setting) && weekdayName(value)) return weekdayName(value);
    if (isOsSetting(setting)) return Utils.getOsTitle(String(value));
    const unit = labelUnit(setting);
    if (unit) return unitValue(unit[1](number(value)));
    if (setting.key === 'cluster.locale' && localeName(String(value))) return <>{localeName(String(value))} <span className="mono settings-key">{String(value)}</span></>;
    if (setting.value_type === 'secret') return <SpaceBetween direction="horizontal" size="xs"><span>Configured</span>{typeof value === 'string' && value.startsWith('arn:') && <Link external
        href={`https://${value.startsWith('arn:aws-cn:') ? 'console.amazonaws.cn' : value.startsWith('arn:aws-us-gov:') ? 'console.amazonaws-us-gov.com' : 'console.aws.amazon.com'}/secretsmanager/secret?name=${encodeURIComponent(value)}&region=${encodeURIComponent(value.split(':')[3])}`}>Open secret</Link>}</SpaceBetween>;
    // numbers, IDs, paths and addresses read as data
    // a short id or host stays on one line (it never breaks at its hyphens); a long one may still wrap anywhere
    return ['integer', 'number'].includes(setting.value_type) || isIdentifier(String(value))
        ? <span className={String(value).length <= 32 ? 'mono settings-id' : 'mono'}>{String(value)}</span> : String(value);
};

// the settings landing shows these few values per group, formatted as the group page shows them
export const GLANCE: Record<string, string[]> = {
    appearance: ['cluster-manager.web_portal.default_landing_page', 'cluster-manager.maintenance.enabled', 'cluster-manager.web_portal.cost_ticker.enabled'],
    'desktop-lifecycle': ['virtual-desktop-controller.dcv_session.allowed_sessions_per_user', 'virtual-desktop-controller.dcv_session.idle_autostop_delay', 'virtual-desktop-controller.controller.enforce_project_budgets'],
    'job-placement': ['scheduler.compute_node_os', 'scheduler.job_provisioning.max_nodes_per_job', 'scheduler.scratch_cleanup.enabled'],
    'ai-access': ['cluster-manager.bedrock.enabled', 'cluster-manager.bedrock.budgets.enabled', 'cluster-manager.bedrock.budgets.action'],
    email: ['cluster.ses.enabled', 'cluster.ses.sender_email', 'cluster-manager.notifications.email.enabled'],
    'sign-in': ['cluster-manager.accounts.reconcile.enabled', 'cluster-manager.oauth2_client.refresh_token_validity_hours'],
    'cost-collection': ['cluster-manager.metrics.cost.enabled', 'cluster-manager.metrics.storage.enabled', 'cluster.costs.compute_rate_multiplier'],
    network: ['cluster.kms.key_type', 'cluster.load_balancers.external_alb.waf.enabled'],
    backup: ['cluster.backups.enabled', 'cluster.backups.backup_plan.rules.default.schedule_expression', 'cluster.backups.enable_restore'],
    monitoring: ['metrics.provider', 'metrics.health.enabled'],
};
/** One value for the landing: units, durations and cron in words ("30 min", "Daily at 05:00 UTC"), never a raw "1800". */
/** Under a budget setting that does nothing while enforcement is off. */
export const BUDGET_NOTE = 'Takes effect when budget enforcement is on';
export const glanceText = (setting: SettingDefinition, value: any): string | undefined => {
    const text = settingText(setting, value);
    if (text == null) return undefined;
    if (/schedule_expression$/.test(setting.path)) return cronReading(String(value)) ?? text;
    if (/\(seconds\)$/.test(setting.label) && Number.isInteger(Number(value))) return seconds(Number(value));
    const unit = labelUnit(setting);
    return unit && !Array.isArray(value) ? unit[1](number(value)) : text;
};

// a switch before what it governs, pairs side by side (catalog order is alphabetical): Bedrock, Email delivery, Scratch cleanup
const KEY_ORDER = ['cluster-manager.bedrock.enabled', 'cluster-manager.bedrock.model_ids', 'cluster-manager.bedrock.budgets.enabled', 'cluster-manager.bedrock.budgets.action', 'cluster-manager.bedrock.budgets.warning_percent',
    'cluster.ses.enabled', 'cluster.ses.sender_email', 'cluster.ses.region', 'cluster.ses.max_sending_rate', 'cluster.ses.account_id',
    // the switch, then the one list (full width), then pairs: retention, per-run limits, digest day beside the share, safety switches
    'scheduler.scratch_cleanup.enabled', 'scheduler.scratch_cleanup.file_systems', 'scheduler.scratch_cleanup.success_retention_days', 'scheduler.scratch_cleanup.failed_retention_days',
    'scheduler.scratch_cleanup.max_folders_per_run', 'scheduler.scratch_cleanup.max_run_bytes_percent', 'scheduler.scratch_cleanup.max_run_share_percent', 'scheduler.scratch_cleanup.digest_weekday',
    'scheduler.scratch_cleanup.dry_run', 'scheduler.scratch_cleanup.kill_switch'];
// a card whose settings are all rarely changed still shows the one or two that say what it does
const INLINE_KEYS = new Set(['global-settings.gpu_settings.instance_families', 'global-settings.gpu_settings.fail_on_missing_driver',
    'scheduler.job_provisioning.queue_mode.fair_share.score_type', 'scheduler.job_provisioning.queue_mode.fair_share.start_score',
    'scheduler.job_provisioning.queue_mode.fair_share.running_job_penalty']);
// Backup policy reads as each switch, then what it backs up, then its rule: cluster, then desktops, then restore
export const backupRank = (setting: SettingDefinition) => {
    const desktop = setting.module === 'virtual-desktop-controller' ? 3 : 0;
    if (setting.path === 'backups.enable_restore') return 6;
    if (/(^|\.)enabled$/.test(setting.path)) return desktop;
    if (/\.selection\.tags$/.test(setting.path)) return desktop + 1;
    if (setting.path.includes('.rules.')) return desktop + 2;
    return 7;
};
// its groups: a switch and its tags carry no heading ('#'), a rule is headed by its name
const backupGroup = (setting: SettingDefinition) => setting.path.includes('.rules.') ? `${setting.module === 'cluster' ? 'Cluster' : 'Desktop'} backup rule: ${setting.path.split('.rules.')[1].split('.')[0]}`
    : backupRank(setting) === 6 ? '#restore' : setting.module === 'cluster' ? '#cluster' : '#desktop';
const isUnset = (setting: SettingDefinition, value: any) => setting.value_type !== 'boolean' && setting.key !== 'cluster-manager.bedrock.model_ids'
    && (value == null || value === '' || (Array.isArray(value) && value.length === 0));

export const isReadOnly = (setting: SettingDefinition) => 'read_only' in setting && setting.read_only === true;
export const isHidden = (setting: SettingDefinition) => 'hidden' in setting && setting.hidden === true;

export default function CatalogSettingsSection({settings, values, moduleId, title, children, highlightedKey, editing, editDisabled, editDisabledReason, onEdit, onEditingEnd, onSaved, onWarning}: {
    settings: SettingDefinition[]; values: Record<string, any>; moduleId: (module: string) => string; title: string; children?: React.ReactNode;
    editing: boolean; editDisabled: boolean; editDisabledReason?: string; highlightedKey?: string | null;
    onEdit: () => void; onEditingEnd: () => void; onSaved: (module: string, patch: Record<string, any>) => void;
    /** the section is switched on but cannot work yet ("On, needs credentials"): its state reads as a warning, not a green On */
    onWarning?: string;
}) {
    const [changes, setChanges] = useState<Record<string, any>>({});
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [advanced, setAdvanced] = useState(false);
    const phone = usePhone();
    const order = (setting: SettingDefinition) => title === 'Metrics' ? (setting.path.replace(/^metrics\./, '') === 'provider' ? -1 : 0) : title === 'Portal' ? ['Title', 'Subtitle', 'Logo URL', 'Administrator email', 'Default landing page', 'Session management'].indexOf(setting.label)
        : title === 'Backup policy' ? backupRank(setting)
        : KEY_ORDER.includes(setting.key) ? KEY_ORDER.indexOf(setting.key) : KEY_ORDER.length;
    // a section's own on/off switch ("Cost header" in Cost header) reads as a state beside the title, not as its first field
    const master = settings.find(setting => setting.value_type === 'boolean' && !isHidden(setting) && setting.label.toLowerCase() === title.toLowerCase());
    const masterOn = master ? settingValue(values[master.module], master.path) === true : undefined;
    const candidates = settings.filter(setting => !isHidden(setting) && (editing || setting !== master)).map(setting => title === 'Amazon Bedrock' && /invocation|usage|retention|claude_code/.test(setting.path) ? {...setting, advanced: true} : setting).sort((a, b) => order(a) - order(b));
    // only an Advanced expander says nothing: its key values (or its first two) sit above it
    const allAdvanced = candidates.length > 2 && candidates.every(setting => setting.advanced);
    const promoted = allAdvanced ? (candidates.some(setting => INLINE_KEYS.has(setting.key)) ? candidates.filter(setting => INLINE_KEYS.has(setting.key)) : candidates.slice(0, 2)) : [];
    const visible = candidates.map(setting => promoted.includes(setting) ? {...setting, advanced: false} : setting);
    const [showUnset, setShowUnset] = useState(false);
    // a default permission profile that the profiles list does not have is flagged, not shown as if it worked
    const [profiles, setProfiles] = useState<string[] | null>(null);
    const hasProfileSetting = settings.some(isProfileSetting);
    useEffect(() => {
        if (!hasProfileSetting) return;
        AppContext.get().client().virtualDesktopUtils().listPermissionProfiles({paginator: {page_size: 1000}})
            .then(result => setProfiles((result.listing ?? []).map(profile => profile.profile_id ?? '')))
            .catch(() => setProfiles(null));
    }, [hasProfileSetting]);
    const missingProfile = (setting: SettingDefinition) => {
        const value = settingValue(values[setting.module], setting.path);
        return isProfileSetting(setting) && profiles != null && typeof value === 'string' && value !== '' && !profiles.includes(value);
    };
    const bedrock = values['cluster-manager']?.bedrock;
    const desktop = values['virtual-desktop-controller']?.bedrock;
    const editable = visible.filter(setting => !isReadOnly(setting));
    const deferred = editable.filter(setting => setting.effect !== 'runtime');
    const effect = ['deployment', 'bootstrap'].find(value => deferred.some(setting => setting.effect === value)) ?? (deferred.length ? 'restart' : null);
    useEffect(() => {if (!editing) setChanges({});}, [editing]);
    // Edit on a card whose only editable settings sit under Advanced opens them, so Edit never shows nothing to change
    const onlyAdvanced = editable.length > 0 && editable.every(setting => setting.advanced);
    useEffect(() => {if (editing && onlyAdvanced) setAdvanced(true);}, [editing, onlyAdvanced]);
    // the card's tag names one effect when every setting shares it; a card that mixes live and deferred settings
    // marks each deferred field instead of listing them all in the header
    const mixed = deferred.length > 0 && deferred.length < editable.length;
    useEffect(() => {if (settings.some(setting => setting.key === highlightedKey && (setting.advanced || (title === 'Amazon Bedrock' && /invocation|usage|retention|claude_code/.test(setting.path))))) setAdvanced(true);}, [settings, highlightedKey, title]);
    const save = async () => {
        if (saving) return;
        setSaving(true); setError(''); setNotice('');
        const saved: string[] = []; const effects = new Set<string>();
        for (const module of Array.from(new Set(editable.filter(setting => setting.key in changes).map(setting => setting.module)))) {
            const patch: Record<string, any> = {}; const flat: Record<string, any> = {};
            for (const setting of editable.filter(setting => setting.module === module && setting.key in changes)) {
                const parts = setting.path.split('.'); const leaf = parts.pop()!;
                parts.reduce((node, part) => node[part] ??= {}, patch)[leaf] = changes[setting.key]; flat[setting.path] = changes[setting.key];
            }
            try {
                const result = await AppContext.get().client().clusterSettings().updateModuleSettings({module_id: moduleId(module), settings: patch});
                if (result.success === false) throw new Error('Settings were not saved.');
                Object.values(result.effects ?? {}).filter(value => value !== 'runtime').forEach(value => effects.add(value));
                saved.push(module); onSaved(module, flat);
                setChanges(current => Object.fromEntries(Object.entries(current).filter(([key]) => !settings.some(setting => setting.module === module && setting.key === key))));
            } catch (reason: any) {
                setError(saveFailure(saved, module, reason.message ?? 'Settings could not be saved.'));
                setNotice(Array.from(effects).map(value => EFFECT_LABELS[value] ?? value).join('. ')); setSaving(false); return;
            }
        }
        setNotice(`${savedNotice(saved)}${effects.size ? ` ${Array.from(effects).map(value => EFFECT_LABELS[value] ?? value).join('. ')}.` : ''}`);
        setSaving(false); setChanges({}); onEditingEnd();
    };
    const actions = editing ? <SpaceBetween direction="horizontal" size="xs">
        <Button disabled={saving} onClick={() => {setChanges({}); setError(''); onEditingEnd();}}>Cancel</Button>
        <Button variant="primary" loading={saving} disabled={saving || !Object.keys(changes).length} onClick={save}>Save</Button>
    </SpaceBetween> : editable.length ? <Button disabled={editDisabled} disabledReason={editDisabledReason} onClick={onEdit}>Edit</Button> : undefined;
    // a setting that only matters while another is on ("When a project is over budget" under Budget enforcement Off) says so
    const budgetsOff = settingValue(values['cluster-manager'], 'bedrock.budgets.enabled') !== true;
    const inactive = (setting: SettingDefinition) => !editing && budgetsOff && /^bedrock\.budgets\.(action|warning_percent)$/.test(setting.path) && setting.module === 'cluster-manager';
    // under the input: Required, the deferred effect on a mixed card, and a cron schedule in words (a duration edits in its own unit, so needs no "= 30 min").
    // The config key is not printed (it doubled the form and broke mid-word on a phone): it is the label's title, and search finds it.
    const constraint = (setting: SettingDefinition) => {
        const current = setting.key in changes ? changes[setting.key] : settingValue(values[setting.module], setting.path);
        const parts = [setting.validation.required && 'Required', mixed && setting.effect !== 'runtime' && (EFFECT_LABELS[setting.effect ?? 'restart'] ?? EFFECT_LABELS.restart),
            /schedule_expression$/.test(setting.path) && typeof current === 'string' && cronReading(current)].filter(Boolean);
        const facts = parts.join(' · ');
        return setting.description || facts ? <>{setting.description && <span className="settings-help">{/\(seconds\)$/.test(setting.label) ? durationHelp(setting.description) : setting.description}</span>}{facts && <span className="settings-help">{facts}</span>}</> : undefined;
    };
    const field = (setting: SettingDefinition, group = '') => <div key={setting.key} id={settingAnchor(setting.key)} className={`setting-editor${setting.key === 'cluster-manager.bedrock.model_ids' ? ' setting-editor--wide' : ''}${highlightedKey === setting.key ? ' setting-highlight' : ''}${inactive(setting) ? ' settings-values--off' : ''}`}>
        {editing && !isReadOnly(setting) ? <FormField label={<span title={setting.key}>{fieldLabel(fieldLabel(setting.label.replace(/\(GB\)$/, '(GiB)').replace(/\s*\(seconds\)$/, ''), title), group)}</span>}
            constraintText={constraint(setting)}>
            <Editor setting={setting} disabled={saving} value={setting.key in changes ? changes[setting.key] : settingValue(values[setting.module], setting.path)}
                onChange={value => {setChanges(current => ({...current, [setting.key]: value})); setNotice('');}}/>
        </FormField> : <KeyValuePairs columns={1} items={[{label: <span title={setting.key}>{fieldLabel(fieldLabel(labelUnit(setting)?.[0] ?? setting.label, title), group)}</span>, value: <>{displayValue(setting, settingValue(values[setting.module], setting.path))}{inactive(setting) && <span className="settings-note">{BUDGET_NOTE}</span>}{missingProfile(setting) && <> <span className="ui-badge ui-tone--warn">Not found</span></>}</>}]}/>}
    </div>;
    // fields flow row by row, so pairs (Title and Subtitle, start and stop) sit side by side in catalog order
    const stack = (items: SettingDefinition[], group = '') => items.length < 2 ? items.map(item => field(item, group))
        : <ColumnLayout columns={2} minColumnWidth={280} variant={editing ? 'default' : 'text-grid'}>{items.map(item => field(item, group))}</ColumnLayout>;
    // read mode: a wall of optional "Not set" values folds behind one button
    const unsetFields = editing ? [] : visible.filter(setting => !setting.advanced && setting !== master && !setting.validation?.required && isUnset(setting, settingValue(values[setting.module], setting.path)));
    // unset optional values fold behind one button; a card with none set gets one line saying so
    const setCount = visible.filter(setting => !setting.advanced && setting !== master).length - unsetFields.length;
    // never over a setting a link points at
    const cleanupOff = masterOn === false && !editing && title === 'Stopped desktop cleanup';
    const canFold = unsetFields.length >= 3 && !unsetFields.some(setting => setting.key === highlightedKey);
    const fields = (advanced: boolean, only?: SettingDefinition[]) => {
        const items = only ?? visible.filter(setting => Boolean(setting.advanced) === advanced && !(canFold && !advanced && unsetFields.includes(setting)));
        if (title === 'Collection' && !advanced) return <SpaceBetween size="m">
            {items.filter(setting => setting.path === 'metrics.cost.enabled').map(item => field(item))}
            {stack(['lookback_days', 'interval_hours'].flatMap(name => items.filter(setting => setting.path === `metrics.cost.${name}`)))}
            {stack(['module_tag', 'project_tag', 'owner_tag'].flatMap(name => items.filter(setting => setting.path === `metrics.cost.${name}`)))}
        </SpaceBetween>;
        const groups = new Map<string, SettingDefinition[]>();
        for (const setting of items) {
            let name = '';
            if (setting.module === 'shared-storage') name = `fs:${setting.path.split('.')[0]}`;
            if (title === 'Backup policy') name = backupGroup(setting);
            else if (setting.path.includes('.rules.')) name = `${setting.module === 'cluster' ? 'Cluster' : 'Desktop'} backup rule: ${setting.path.split('.rules.')[1].split('.')[0]}`;
            else if (title === 'Directory mapping') name = DIRECTORY_HEADINGS[setting.path.split('.')[0]] ?? sentenceCase(setting.path.split('.')[0].replaceAll('_', ' '));
            else if (title === 'Metrics') name = metricsGroup(setting);
            else if (title === 'Portal' && setting.path.startsWith('web_terminal.')) name = 'Browser terminal';
            else if (title === 'Network and connectivity') name = setting.path.startsWith('network.vpc_interface_endpoints.') ? 'VPC interface endpoints' : setting.path.startsWith('network.subnet_config.') ? 'Subnets' : '';
            else if (title === 'Load balancers and certificates') name = loadBalancerGroup(setting);
            else if (setting.path.startsWith('iam.') || (setting.value_type === 'list' && /iam|policy_arns/.test(setting.path))) name = 'IAM policies';
            groups.set(name, [...(groups.get(name) ?? []), setting]);
        }
        // settings that belong to no rule or file system come first, so a cluster-wide switch never reads as part of a rule
        return Array.from(groups).sort(([a], [b]) => Number(a !== '') - Number(b !== '')).map(([name, entries]) => {
            // the subgroup heading names the file system or backup rule, so its labels drop that prefix
            const rule = /^(Cluster|Desktop) backup rule: (.+)$/.exec(name);
            const prefix = rule ? `${rule[1]} ${rule[2]}:` : entries[0]?.module === 'shared-storage' ? name.slice(3) : '';
            const blocks: React.ReactNode[] = []; let short: SettingDefinition[] = [];
            const flush = () => {if (short.length) {blocks.push(<React.Fragment key={short[0].key}>{stack(short, prefix)}</React.Fragment>); short = [];}};
            for (const setting of entries) {
                // a short list sits beside the switch before it instead of leaving both alone on their rows
                if (setting.key === 'scheduler.scratch_cleanup.file_systems' && short.length % 2 === 1) short.push(setting);
                else if (setting.value_type === 'list' || setting.key === 'cluster-manager.bedrock.model_ids') {flush(); blocks.push(field(setting, prefix));}
                else short.push(setting);
            }
            flush();
            return <div className="settings-subgroup" key={name}><SpaceBetween size="m">{name && !name.startsWith('#') && <Header variant="h3">{subgroupHeading(name)}</Header>}{blocks}</SpaceBetween></div>;
        });
    };
    // a cleanup that is on but set to preview deletes nothing: the card says so, not a green On
    const preview = settings.find(setting => setting.value_type === 'boolean' && /(^|\.)dry_run$/.test(setting.path));
    const previewOnly = masterOn === true && !!preview && settingValue(values[preview.module], preview.path) === true;
    const warn = onWarning ?? (previewOnly ? 'preview only' : undefined);
    const stateText = masterOn ? warn ? `On, ${warn}` : 'On' : 'Off';
    const state = masterOn !== undefined && !editing && <span id={settingAnchor(master!.key)} title={master!.key} className={`settings-state settings-state--${masterOn ? warn ? 'warn' : 'on' : 'off'}${highlightedKey === master!.key ? ' setting-highlight' : ''}`} aria-label={`${title} ${stateText.toLowerCase()}`}>{stateText}</span>;
    return <Container className={editing ? 'settings-card settings-card--editing' : 'settings-card'}
        // a long card on a phone keeps Cancel and Save in reach: they ride at its foot, stuck to the screen's bottom edge
        footer={editing && phone ? <div className="settings-card__sticky-actions">{actions}</div> : undefined}
        header={<Header variant="h2" actions={editing && phone ? undefined : actions} info={state || undefined}
        description={effect && !(editing && mixed) ? <span className="settings-effect">{EFFECT_LABELS[effect]}</span> : undefined}>
        {title}
    </Header>}><SpaceBetween size="m">
        {/* the reason Edit is off, in words a touch screen can read: a hover-only tooltip is a dead end on a phone */}
        {!editing && editDisabled && editDisabledReason && <p className="settings-unavailable">Edit unavailable. {editDisabledReason}
            {/* shortcut: keyed on the provider reason's wording; pass a link with the reason if a second fixable reason appears */}
            {/DogStatsD/.test(editDisabledReason) && <> <Link href="#/cluster/settings/monitoring">Change in Monitoring</Link></>}</p>}
        {error && <Alert type="error">{error}</Alert>}{notice && <Alert type="success">{notice}</Alert>}
        {children}
        {title === 'Amazon Bedrock' && <SpaceBetween size="m">
            {bedrock?.enabled && !bedrock?.invocation_log_role_arn && <Alert type="warning" header="Bedrock is enabled, but the cluster-manager module has not been redeployed">Redeploy the module to provision project permissions and invocation logging, then update affected projects to retry reconciliation.</Alert>}
            {bedrock?.enabled && AppContext.get().getClusterSettingsService().isVirtualDesktopDeployed() && !desktop?.project_pass_role_arn && <Alert type="warning" header="Bedrock is enabled, but the virtual-desktop-controller module has not been redeployed">Redeploy the module before launching desktops that use project roles.</Alert>}
            {bedrock?.enabled && bedrock?.invocation_logging?.manage_configuration === false && <Alert type="info" header="IDEA is not managing Bedrock model invocation logging">Configure delivery to <span>{bedrock.invocation_log_group_name}</span> to collect usage. Budget enforcement follows collected usage.</Alert>}
            <p>Models approved here can be granted to individual projects. Budget enforcement follows collected usage.</p>
        </SpaceBetween>}
        {/* a switched-off section keeps its values, set quieter so nobody reads them as live */}
        {cleanupOff
            // nothing is deleted, so its thresholds would read as live policy: one line, plus what stays safe if it is turned on
            ? <SpaceBetween size="m">{/* the folded settings keep their anchors, so a search result still lands on the card */}<p>{visible.filter(setting => !setting.path.endsWith('.keep_tags')).map(setting => <span key={setting.key} id={settingAnchor(setting.key)}/>)}Off. Stopped desktops are not deleted.</p>{visible.filter(setting => setting.path.endsWith('.keep_tags')).map(setting => field(setting))}</SpaceBetween>
            : masterOn === false && !editing ? <div className="settings-values--off">{fields(false)}</div> : fields(false)}
        {/* a card where nothing is set says so in one line instead of a column of Not set */}
        {/* a cleanup that is off already reads as one line: its unset thresholds stay folded into it */}
        {canFold && !cleanupOff && setCount <= 0 && <p className="admin-muted">None of these {unsetFields.length} settings is set; the defaults apply.</p>}
        {canFold && !cleanupOff && <ExpandableSection headerText={`${unsetFields.length} unset settings`} expanded={showUnset} onChange={event => setShowUnset(event.detail.expanded)}>
            {showUnset && <SpaceBetween size="m">{fields(false, unsetFields)}</SpaceBetween>}</ExpandableSection>}
        {visible.some(setting => setting.advanced) && <ExpandableSection headerText="Advanced" expanded={advanced} onChange={event => setAdvanced(event.detail.expanded)}
            headerDescription={allAdvanced ? (count => `${count} more ${count === 1 ? 'setting' : 'settings'}, rarely changed`)(visible.filter(setting => setting.advanced).length) : undefined}><SpaceBetween size="m">{title === 'Amazon Bedrock' && <Alert type="info">Payload capture stores model prompts and responses in invocation logs. Enable it only when this data may be retained. Account and Region logging changes require an explicit choice.</Alert>}{fields(true)}</SpaceBetween></ExpandableSection>}
    </SpaceBetween></Container>;
}
