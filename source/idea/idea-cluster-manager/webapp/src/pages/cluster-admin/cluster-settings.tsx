/*
 * The two cluster cards that are not catalog-driven (Maintenance notice, Account synchronization),
 * plus the cluster values the settings hub merges under its catalog values. The old per-module
 * tabs this file used to build were no longer rendered anywhere and are gone.
 */
import React, {useEffect, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {Alert, Button, Container, FormField, Header, Input, KeyValuePairs, SpaceBetween, Textarea, Toggle} from '../../ui';
import {AppContext} from '../../common';
import {Constants} from '../../common/constants';
import AccountReconcileSettings from './account-reconcile-settings';
import {SettingsSection, SettingsSource} from './settings-sections';

export const MAINTENANCE_EDITOR = 'appearance:Maintenance notice';
const RECONCILE_EDITOR = 'sign-in:Account synchronization';

interface Maintenance {enabled: boolean; message: string; ends_at: string}
const maintenanceOf = (clusterManager: any): Maintenance => ({
    enabled: clusterManager?.maintenance?.enabled === true,
    message: String(clusterManager?.maintenance?.message ?? ''),
    ends_at: String(clusterManager?.maintenance?.ends_at ?? ''),
});

export function MaintenanceNotice({saved, editing, editDisabled, onEditingChange, onSaved}: {
    saved: Maintenance; editing: boolean; editDisabled: boolean; onEditingChange: (editing: boolean) => void; onSaved: (maintenance: Maintenance) => void;
}) {
    const [draft, setDraft] = useState(saved);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState(false);
    // a fresh draft each time editing starts; leaving (cancel, another card, navigation) drops it
    useEffect(() => {
        setDraft(saved);
        if (!editing) setError(null);
    }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

    // All three keys are written together, so the banner never shows the previous window's message
    // and end time. The settings API owns the end-time rule: no second parser here.
    const save = async () => {
        if (busy) return;
        const next = {enabled: draft.enabled, message: draft.message.trim(), ends_at: draft.ends_at.trim()};
        const service = AppContext.get().getClusterSettingsService();
        setBusy(true); setError(null); setNotice(false);
        try {
            const result = await AppContext.get().client().clusterSettings().updateModuleSettings({
                module_id: service.getModuleId(Constants.MODULE_CLUSTER_MANAGER) || Constants.MODULE_CLUSTER_MANAGER,
                settings: {maintenance: next}
            });
            if (result.success !== true) {
                setError('Failed to update the maintenance settings.');
                return;
            }
            onSaved(next);
            setNotice(true);
            onEditingChange(false);
        } catch (reason: any) {
            setError(reason?.message ?? String(reason));
        } finally {
            setBusy(false);
        }
    };

    const shown = editing ? draft : saved;
    // the description sits in the body, as on the other settings cards (Cost header), so the header is the title, its state and Edit
    return <Container header={<Header variant="h2"
        actions={editing
            ? <SpaceBetween direction="horizontal" size="xs">
                <Button disabled={busy} onClick={() => onEditingChange(false)}>Cancel</Button>
                <Button variant="primary" loading={busy} onClick={save}>Save</Button>
            </SpaceBetween>
            : <Button disabled={editDisabled} onClick={() => {setNotice(false); onEditingChange(true);}}>Edit</Button>}
        info={!editing && <span id="setting-cluster-manager.maintenance.enabled" className={`settings-state settings-state--${saved.enabled ? 'on' : 'off'}`} aria-label={`Maintenance notice ${saved.enabled ? 'on' : 'off'}`}>{saved.enabled ? 'On' : 'Off'}</span>}>Maintenance notice</Header>}>
        <SpaceBetween size="m">
            <p>A warning banner on every portal page, including the sign-in page. While it is on, the scheduler also refuses new job submissions with the same message.</p>
            {error && <Alert type="error" dismissible onDismiss={() => setError(null)}>{error}</Alert>}
            {notice && <Alert type="success" dismissible onDismiss={() => setNotice(false)}>Maintenance notice saved.</Alert>}
            {editing ? <SpaceBetween size="m">
                <div id="setting-cluster-manager.maintenance.enabled">
                    <Toggle checked={shown.enabled} disabled={busy} onChange={event => setDraft({...draft, enabled: event.detail.checked})}>Maintenance notice</Toggle>
                </div>
                <div id="setting-cluster-manager.maintenance.message">
                    <FormField label="Message" description="Plain text, shown to every user." stretch>
                        <Textarea value={shown.message} rows={3} disabled={busy} placeholder="The HPC scheduler is closed for a cluster upgrade. Running desktops are unaffected."
                            onChange={event => setDraft({...draft, message: event.detail.value})}/>
                    </FormField>
                </div>
                <div id="setting-cluster-manager.maintenance.ends_at">
                    <FormField label="Expected end (optional)"
                        description="ISO 8601, for example 2026-09-15T18:00:00Z. A value with no offset is read as UTC, and each user sees it in their own timezone. Leave empty to show no end time. This does not automatically reopen submissions.">
                        <Input value={shown.ends_at} disabled={busy} placeholder="2026-09-15T18:00:00Z" className="mono" onChange={event => setDraft({...draft, ends_at: event.detail.value})}/>
                    </FormField>
                </div>
            </SpaceBetween> : <KeyValuePairs columns={2} items={[
                {label: 'Message', value: <span id="setting-cluster-manager.maintenance.message">{shown.message || 'Not set'}</span>},
                {label: 'Expected end', value: <span id="setting-cluster-manager.maintenance.ends_at">{shown.ends_at ? <span className="mono">{shown.ends_at}</span> : 'Not set'}</span>},
            ]}/>}
            <p className="admin-muted">The end time is informational. Turn the notice off when maintenance is complete; nothing reopens job submissions automatically.</p>
        </SpaceBetween>
    </Container>;
}

const SOURCES = [
    ['cluster', 'cluster', (service: any) => service.getClusterSettings()],
    ['shared-storage', 'shared storage', (service: any) => service.getSharedStorageSettings()],
    ['cluster-manager', 'cluster manager', (service: any) => service.getModuleSettings(Constants.MODULE_CLUSTER_MANAGER)],
    // account reconciliation's "Also check Okta" falls back to this when its own fresh read fails
    ['identity-provider', 'identity provider', (service: any) => service.getIdentityProviderSettings()],
    // read for the Bedrock notice only: a failed read must not show an error
    ['virtual-desktop-controller', 'desktop controller', (service: any) => service.getVirtualDesktopSettings().catch(() => ({}))],
] as const;

export default function ClusterSettings({renderSections, activeEditor, onEditingChange}: {
    renderSections: (source: SettingsSource) => React.ReactNode; activeEditor?: string | null; onEditingChange?: (editor: string | null) => void; [page: string]: any;
}) {
    const [params] = useSearchParams();
    const [values, setValues] = useState<Record<string, any>>({});
    const [errors, setErrors] = useState<string[]>([]);
    useEffect(() => {
        let cancelled = false;
        const service = AppContext.get().getClusterSettingsService();
        // one read that fails must not blank the others: it reads as unset and is reported
        void Promise.allSettled(SOURCES.map(([, , read]) => Promise.resolve().then(() => read(service)))).then(results => {
            if (cancelled) return;
            const loaded: Record<string, any> = {};
            const failed: string[] = [];
            results.forEach((result, index) => {
                const [module, label] = SOURCES[index];
                loaded[module] = result.status === 'fulfilled' ? result.value ?? {} : {};
                if (result.status === 'rejected') {
                    console.error('Failed to read cluster settings:', result.reason);
                    failed.push(`Could not read ${label} settings.`);
                }
            });
            setValues(loaded);
            setErrors(failed);
        });
        return () => {cancelled = true;};
    }, []);

    const editor = (key: string) => ({
        editing: activeEditor === key,
        editDisabled: Boolean(activeEditor && activeEditor !== key),
        onEditingChange: (editing: boolean) => onEditingChange?.(editing ? key : null),
    });
    const sections: SettingsSection[] = [
        {id: 'maintenance', label: 'Maintenance', content: <MaintenanceNotice {...editor(MAINTENANCE_EDITOR)} saved={maintenanceOf(values['cluster-manager'])}
            onSaved={maintenance => setValues(current => ({...current, 'cluster-manager': {...current['cluster-manager'], maintenance}}))}/>},
        {id: 'account-reconciliation', label: 'Account reconciliation', content: <AccountReconcileSettings active={true} identityProvider={values['identity-provider'] ?? null} mode="policy"
            highlightedKey={params.get('key')} editDisabled={editor(RECONCILE_EDITOR).editDisabled} onEditingChange={editor(RECONCILE_EDITOR).onEditingChange}/>},
    ];
    return <>{renderSections({sections, values, errors})}</>;
}
