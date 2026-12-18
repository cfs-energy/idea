import React, {useEffect, useRef, useState} from 'react';
import {Alert, Box, Button, Checkbox, ColumnLayout, Container, EmptyState, ExpandableSection, FormField, Header, Input, KeyValuePairs, Link, Modal, SpaceBetween, StatusIndicator, Table, Toggle} from '../../ui';
import {AppContext} from '../../common';
import {Constants} from '../../common/constants';
import {ReconcileReport} from '../../client/accounts-client';

const defaults = {enabled: false, interval_minutes: 60, dry_run: true, reenable: true, max_disable_fraction: 0.25, check_cognito: false, okta: {org_url: '', api_token_secret_arn: ''}};
const flags = {dry_run: 'Periodic dry run', reenable: 'Re-enable restored users', check_cognito: 'Check Cognito'};
const REFUSAL_REASONS: Record<string, string> = {
    'max_disable_fraction exceeded': 'This would disable more accounts than the limit allows',
    'upstream error fraction exceeded': 'Too many account checks failed',
    'account inventory or configuration read failed': 'Accounts or settings could not be read',
};
// a run time to the minute, like the other admin lists ("Dec 16, 2026, 2:48 PM")
const timestamp = (value: number) => new Date(Number(value) * 1000).toLocaleString(undefined, {year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const accounts = (count: number) => `${count} ${count === 1 ? 'account' : 'accounts'}`;
const ACTIONS: Record<string, string> = {disable: 'Disable', enable: 'Re-enable', error: 'Could not check'};
const SOURCES: Record<string, string> = {directory: 'Directory', okta: 'Okta', cognito: 'Cognito'};

export default function AccountReconcileSettings({active, identityProvider, mode = 'all', editDisabled = false, onEditingChange, highlightedKey}: {highlightedKey?: string | null; editDisabled?: boolean; onEditingChange?: (editing: boolean) => void; active: boolean; identityProvider: any; mode?: 'policy' | 'runs' | 'all'}) {
    const [values, setValues] = useState(defaults);
    const [stored, setStored] = useState<any>(null);
    const [interval, setInterval] = useState('');
    const [fraction, setFraction] = useState('');
    const [alsoOkta, setAlsoOkta] = useState(false);
    const [report, setReport] = useState<ReconcileReport | null>(null);
    const [reportDryRun, setReportDryRun] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [saved, setSaved] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [applyModalVisible, setApplyModalVisible] = useState(false);
    const [overrideModalVisible, setOverrideModalVisible] = useState(false);
    const [running, setRunning] = useState(false);
    // a later poll may clear its own failure, never a validation message
    const pollError = useRef('');
    const [freshIdentityProvider, setFreshIdentityProvider] = useState<any>(null);
    const provider = freshIdentityProvider ?? identityProvider;
    const providerIsOkta = [provider?.provider, provider?.cognito?.sso_idp_provider_name]
        .some(provider => String(provider ?? '').toLowerCase() === 'okta');
    const moduleId = () => AppContext.get().getClusterSettingsService().getModuleId(Constants.MODULE_CLUSTER_MANAGER) || Constants.MODULE_CLUSTER_MANAGER;
    const fetchSettings = async () => {
        const result = await AppContext.get().client().clusterSettings().getModuleSettings({module_id: moduleId()});
        const settings = (result.settings as any)?.accounts?.reconcile;
        if (!settings) throw new Error('Reconciliation settings could not be read. Reopen this page with administrator access.');
        return settings;
    };
    const showSettings = (settings: any) => {
        const loaded = {...defaults, ...settings, okta: {org_url: settings.okta?.org_url ?? '', api_token_secret_arn: settings.okta?.api_token_secret_arn ?? ''}};
        setValues(loaded);
        setInterval(String(loaded.interval_minutes));
        setFraction(String(loaded.max_disable_fraction));
        setAlsoOkta(Boolean(loaded.okta.org_url || loaded.okta.api_token_secret_arn));
        setStored(settings);
    };
    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        setLoading(true); setStored(null); setReport(null); setError(''); setSaved(false); setExpanded(false);
        setFreshIdentityProvider(null);
        const providerId = AppContext.get().getClusterSettingsService().getModuleId(Constants.MODULE_IDENTITY_PROVIDER);
        if (providerId) {
            AppContext.get().client().clusterSettings().getModuleSettings({module_id: providerId}).then(result => {
                if (!cancelled) setFreshIdentityProvider(result.settings);
            }).catch(e => {if (!cancelled) setError(e?.message ?? String(e));});
        }
        fetchSettings().then(settings => {
            if (cancelled) return;
            showSettings(settings);
            setReport(settings.last_run?.report ?? null);
            setReportDryRun(settings.last_run?.report?.dry_run ?? true);
        }).catch(e => {if (!cancelled) setError(e?.message ?? String(e));})
            .finally(() => {if (!cancelled) setLoading(false);});
        return () => {cancelled = true;};
    }, [active]);
    useEffect(() => {
        if (!active || loading || busy || !stored) return;
        let cancelled = false;
        const timer = window.setInterval(() => {
            fetchSettings().then(settings => {
                if (cancelled) return;
                setStored(settings);
                setError(current => current && current === pollError.current ? '' : current);
                if (settings.last_run && settings.last_run.at !== stored.last_run?.at) {
                    setReport(settings.last_run.report);
                    setReportDryRun(settings.last_run.report.dry_run);
                }
            }).catch(e => {
                if (cancelled) return;
                pollError.current = e?.message ?? String(e);
                setError(pollError.current);
            });
        }, 10000);
        return () => {cancelled = true; window.clearInterval(timer);};
    }, [active, loading, busy, stored]);

    useEffect(() => {
        if (highlightedKey?.startsWith('cluster-manager.accounts.reconcile.') && highlightedKey !== 'cluster-manager.accounts.reconcile.enabled') setExpanded(true);
    }, [highlightedKey]);

    const write = async (settings: any) => {
        onEditingChange?.(true);
        setBusy(true); setError(''); setSaved(false);
        try {
            const result = await AppContext.get().client().clusterSettings().updateModuleSettings({module_id: moduleId(), settings: {accounts: {reconcile: settings}}});
            if (!result.success) throw new Error('Failed to update reconciliation settings.');
            showSettings(await fetchSettings());
            setSaved(true); if (onEditingChange) setExpanded(false); onEditingChange?.(false);
        } catch (e: any) {setError(e?.message ?? String(e));}
        finally {setBusy(false);}
    };
    const save = async () => {
        setError(''); setSaved(false);
        if (!interval.trim() || !Number.isInteger(Number(interval)) || Number(interval) < 1 || Number(interval) > 1440) {
            setError('Interval must be an integer from 1 to 1440 minutes.'); return;
        }
        if (!fraction.trim() || !Number.isFinite(Number(fraction)) || Number(fraction) < 0 || Number(fraction) > 1) {
            setError('Maximum disable fraction must be a number from 0 to 1.'); return;
        }
        const {org_url: org, api_token_secret_arn: secret} = (providerIsOkta || alsoOkta) ? values.okta : {org_url: '', api_token_secret_arn: ''};
        if (Boolean(org) !== Boolean(secret)) {setError('Both Okta settings are required.'); return;}
        if (org) {
            try {
                const url = new URL(org);
                if (!org.startsWith('https://') || url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '') || url.port || /\s/.test(org)) throw new Error();
            } catch {setError('Okta org URL must be an HTTPS origin on port 443.'); return;}
        }
        if (secret && !/^arn:aws(?:-us-gov|-cn)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(secret)) {
            setError('Okta token must be a Secrets Manager secret ARN.'); return;
        }
        await write({enabled: stored.enabled, interval_minutes: Number(interval), max_disable_fraction: Number(fraction),
            dry_run: values.dry_run, reenable: values.reenable, check_cognito: values.check_cognito,
            okta: (providerIsOkta || alsoOkta) ? values.okta : {org_url: '', api_token_secret_arn: ''}});
    };
    const run = async (mode: boolean, override = false) => {
        setBusy(true); setRunning(true); setError('');
        try {
            const result = await AppContext.get().client().accounts().reconcileUsers({dry_run: mode, override_max_disable_fraction: override});
            setReport(result); setReportDryRun(mode);
            setStored(await fetchSettings());
        } catch (e: any) {setError(e?.message ?? String(e));}
        finally {setBusy(false); setRunning(false);}
    };
    const nextRun = !stored?.enabled ? 'Off' : stored.last_completed
        ? timestamp(Number(stored.last_completed) + Number(stored.interval_minutes) * 60) : 'Due now';
    const lastRun = stored?.last_run;
    const freshPreview = lastRun?.report?.dry_run && Number(lastRun.at) > Number(stored?.last_saved ?? 0)
        ? lastRun.report : null;
    const dirty = stored && (values.dry_run !== stored.dry_run || values.reenable !== stored.reenable || values.check_cognito !== stored.check_cognito
        || interval !== String(stored.interval_minutes) || fraction !== String(stored.max_disable_fraction)
        || values.okta.org_url !== (stored.okta?.org_url ?? '') || values.okta.api_token_secret_arn !== (stored.okta?.api_token_secret_arn ?? '')
        || (!alsoOkta && !providerIsOkta && Boolean(stored.okta?.org_url || stored.okta?.api_token_secret_arn)));
    const manualActions = <SpaceBetween direction="horizontal" size="s">
        {/* a preview changes nothing, so another card's edit does not lock it */}
        <Button disabled={busy} loading={running} onClick={() => run(true)}>Preview changes</Button>
        {/* rare and consequential: a plain button behind a confirmation, never the page's copper primary */}
        <Button disabled={busy || editDisabled} onClick={() => setApplyModalVisible(true)}>Run reconciliation</Button>
    </SpaceBetween>;
    return <>
    {applyModalVisible && <Modal
        visible={applyModalVisible}
        onDismiss={() => !busy && setApplyModalVisible(false)}
        header="Apply reconciliation now?"
        footer={<SpaceBetween direction="horizontal" size="xs">
            <Button disabled={busy || editDisabled} onClick={() => setApplyModalVisible(false)}>Cancel</Button>
            <Button disabled={busy || editDisabled} variant="primary" onClick={() => {setApplyModalVisible(false); run(false);}}>Apply reconciliation</Button>
        </SpaceBetween>}>
        <SpaceBetween size="s">
            {freshPreview
                ? <div>The latest dry run would disable {accounts(freshPreview.would_disable ?? 0)} and re-enable {accounts(freshPreview.would_reenable ?? 0)}.</div>
                : <div><div>Run a dry run first to see the changes</div><Button disabled={busy} onClick={() => {setApplyModalVisible(false); run(true);}}>Preview changes</Button></div>}
            {dirty && <div>Pending changes are not included. This run uses the saved policy.</div>}
        </SpaceBetween>
    </Modal>}
    {overrideModalVisible && report && <Modal
        visible
        onDismiss={() => setOverrideModalVisible(false)}
        header="Go past the limit?"
        footer={<SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => setOverrideModalVisible(false)}>Cancel</Button>
            <Button variant="primary" disabled={busy || editDisabled} onClick={() => {setOverrideModalVisible(false); run(reportDryRun, true);}}>{reportDryRun ? 'Preview past the limit' : 'Disable accounts'}</Button>
        </SpaceBetween>}>
        {reportDryRun
            ? <div>This previews past the limit. Nothing changes.</div>
            : <div>This disables {report.would_disable ?? 0} of {report.eligible_enabled ?? 0} accounts, more than the limit allows, and those people lose access.</div>}
    </Modal>}
    <Container className="account-sync-card" header={<Header
        variant="h2"
        description="Keep IDEA user state aligned with the directory. Protected accounts are excluded."
        actions={!loading && stored ? manualActions : undefined}>
        {mode === 'policy' ? 'Account synchronization' : 'Reconciliation'}
    </Header>}>
        <SpaceBetween size="l">
            {error && <Alert type="error">{error}</Alert>}
            {running && <StatusIndicator type="loading">Checking accounts…</StatusIndicator>}
            {loading && <div>Loading saved reconciliation settings…</div>}
            {!loading && !stored && <Button onClick={() => window.location.reload()}>Reload settings</Button>}
            {!loading && stored && <SpaceBetween size="l">
            {mode !== 'runs' && <SpaceBetween size="s">
            {saved && <Alert type="success">Reconciliation settings saved. The periodic worker has been notified.</Alert>}
            {/* an instant switch, unlike the Edit-then-Save sections: its description says so */}
            <Toggle ariaLabel="Scheduled runs" checked={Boolean(stored.enabled)} disabled={busy || editDisabled} onChange={e => write({enabled: e.detail.checked})}
                description="Applies as soon as you switch it.">Scheduled runs</Toggle>
            <div className="admin-muted">
                {stored.enabled ? <>Next run <span className="mono">{nextRun}</span>.</> : 'Off. You can still preview changes or run reconciliation by hand.'}
                {stored.last_saved ? <> Policy last changed <span className="mono">{timestamp(stored.last_saved)}</span>.</> : null}
                {dirty ? ' Unsaved advanced changes.' : ''}
            </div>
            </SpaceBetween>}
            {mode !== 'policy' && <SpaceBetween size="s">
            {lastRun || stored.last_completed ? <KeyValuePairs columns={3} items={[
                {label: 'Last run', value: <span className="mono">{timestamp(lastRun?.at ?? stored.last_completed)}</span>},
                {label: 'Result', value: !lastRun ? <Box variant="span" color="text-status-inactive">Unavailable</Box>
                    : <StatusIndicator type={lastRun.report.refused ? 'warning' : lastRun.report.errors ? 'error' : 'success'}>
                        {`${lastRun.report.refused ? 'Refused' : lastRun.report.errors ? 'Completed with errors' : 'Completed'} (${lastRun.report.dry_run ? 'dry run' : 'applied'})`}
                    </StatusIndicator>},
                {label: 'Next scheduled run', value: stored.enabled && stored.last_completed ? <span className="mono">{nextRun}</span> : nextRun},
            ]}/> : <EmptyState level={3} title="No runs yet">Preview changes to see what a run would do. Nothing changes until you run reconciliation.{stored.enabled ? '' : ' Scheduled runs are off.'}</EmptyState>}
            <Link href="#/cluster/settings?group=account-synchronization">Edit the synchronization policy in Settings</Link>
            {dirty && <div>Run now uses the saved settings. Save advanced changes to use them.</div>}
            </SpaceBetween>}
            {mode !== 'runs' && <ExpandableSection headerText="Advanced" expanded={expanded} onChange={e => {if (editDisabled) return; setExpanded(e.detail.expanded); onEditingChange?.(e.detail.expanded || Boolean(dirty));}}>
            {expanded && (
            <SpaceBetween size="m">
            <ColumnLayout columns={2} minColumnWidth={280}><SpaceBetween size="m">
            {(Object.keys(flags) as Array<keyof typeof flags>).map(key => <Checkbox key={key} checked={values[key]} disabled={busy || editDisabled} onChange={e => setValues({...values, [key]: e.detail.checked})}>{flags[key]}</Checkbox>)}
            </SpaceBetween><SpaceBetween size="m">
            <FormField label="Interval (minutes)" description="1–1440 minutes between periodic runs."><Input ariaLabel="Interval (minutes)" value={interval} disabled={busy || editDisabled} onChange={e => setInterval(e.detail.value)}/></FormField>
            <FormField label="Maximum disable fraction" description="0–1; refuse when proposed disables exceed this fraction of eligible enabled users, or read errors exceed this fraction of checked users."><Input ariaLabel="Maximum disable fraction" value={fraction} disabled={busy || editDisabled} onChange={e => setFraction(e.detail.value)}/></FormField>
            </SpaceBetween></ColumnLayout>
            {!providerIsOkta && <Checkbox checked={alsoOkta} disabled={busy || editDisabled} onChange={e => setAlsoOkta(e.detail.checked)}>Also check Okta</Checkbox>}
            {(providerIsOkta || alsoOkta) && <ColumnLayout columns={2} minColumnWidth={280}>
            <FormField label="Okta org URL" description="Deployment-approved HTTPS origin; set both Okta fields or leave both empty."><Input ariaLabel="Okta org URL" value={values.okta.org_url ?? ''} disabled={busy || editDisabled} onChange={e => setValues({...values, okta: {...values.okta, org_url: e.detail.value}})}/></FormField>
            <FormField label="Okta token secret ARN" description="Secrets Manager ARN, never the token. Redeploy cluster-manager IAM permissions after changing it; an encrypted secret may also need a decrypt grant."><Input ariaLabel="Okta token secret ARN" value={values.okta.api_token_secret_arn ?? ''} disabled={busy || editDisabled} onChange={e => setValues({...values, okta: {...values.okta, api_token_secret_arn: e.detail.value}})}/></FormField>
            </ColumnLayout>}
            <SpaceBetween direction="horizontal" size="xs"><Button ariaLabel="Cancel reconciliation changes" disabled={busy || editDisabled} onClick={() => {showSettings(stored); setError(''); setExpanded(false); onEditingChange?.(false);}}>Cancel</Button><Button disabled={busy || editDisabled} onClick={save}>Save reconciliation settings</Button></SpaceBetween>
            </SpaceBetween>
            )}
            </ExpandableSection>}
            </SpaceBetween>}
            {mode === 'policy' && <Link href="#/cluster/reconciliation-runs">View reconciliation history</Link>}
            {mode !== 'policy' && report && <SpaceBetween size="m">
                {Boolean(report.refused) && <Alert type="warning" header="Reconciliation refused">{REFUSAL_REASONS[report.reason ?? ''] ?? report.reason}. Proposed disables: {report.would_disable ?? 0} of {report.eligible_enabled ?? 0} eligible enabled users; cap: {report.max_disable_fraction ?? 0}.
                    {report.reason === 'max_disable_fraction exceeded' && <Button disabled={busy || editDisabled} onClick={() => setOverrideModalVisible(true)}>Proceed anyway</Button>}
                </Alert>}
                {/* a dry run changes nothing, so its Disabled and Re-enabled counts are always 0: only an applied run shows them */}
                <div className="admin-report-summary"><Table cardColumns={false} header={<Header variant="h3">{reportDryRun ? 'Dry-run report' : 'Applied-run report'}</Header>} items={[
                    {label: 'Checked', count: report.checked}, {label: 'Would disable', count: report.would_disable ?? 0},
                    {label: 'Would re-enable', count: report.would_reenable ?? 0}, {label: 'Missing', count: report.missing},
                    {label: 'Errors', count: report.errors},
                    ...(reportDryRun ? [] : [{label: 'Disabled', count: report.disabled}, {label: 'Re-enabled', count: report.reenabled}]),
                ]} columnDefinitions={[{id: 'label', header: 'Result', cell: item => item.label}, {id: 'count', header: 'Count', cell: item => <span className="mono">{item.count ?? '—'}</span>, align: 'end'}]}/></div>
                {report.truncated && <div>The saved report shows the first 100 rows. Run again for a full report.</div>}
                {/* a report without rows (an older or partial answer) still renders its counts */}
                <Table items={report.changes ?? []} empty="No proposed changes" columnDefinitions={[
                    {id: 'user', header: 'User', cell: item => <span className="mono">{item.username}</span>, isRowHeader: true},
                    {id: 'action', header: 'Action', cell: item => ACTIONS[item.action] ?? item.action},
                    {id: 'upstream', header: 'Upstream', cell: item => Object.entries(item.upstream ?? {}).map(([key, value]) => `${SOURCES[key] ?? key} ${value}`).join(' · ') || '—'},
                    // an Error column only when a row has one; Applied only for a run that applied
                    ...((report.changes ?? []).some(item => item.error) ? [{id: 'error', header: 'Error', cell: (item: ReconcileReport['changes'][number]) => item.error ?? ''}] : []),
                    ...(reportDryRun ? [] : [{id: 'applied', header: 'Applied', cell: (item: ReconcileReport['changes'][number]) => item.applied === true ? 'Yes' : 'No'}]),
                ]}/>
            </SpaceBetween>}
        </SpaceBetween>
    </Container>
    </>;
}
