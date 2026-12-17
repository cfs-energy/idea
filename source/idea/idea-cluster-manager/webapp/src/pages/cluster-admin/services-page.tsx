import React, {useEffect, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {Alert, Box, Container, CopyToClipboard, Header, KeyValuePairs, Link, SpaceBetween, StatusIndicator} from '../../ui';
import {AppContext} from '../../common';
import IdeaAppLayout, {IdeaAppLayoutProps} from '../../components/app-layout';
import {hasAccess} from '../../navigation/task-navigation';
import ConfigUtils from '../../common/config-utils';
import Utils from '../../common/utils';
import dot from '../../common/dot';
import ClusterServices, {hasContainerControlPlane, moduleTitle, SERVICE_GROUPS} from './cluster-services';
import './admin.css';

const DOCS = 'https://docs.idea-hpc.com/first-time-users/cluster-operations';
const muted = (text: string) => <Box variant="span" color="text-status-inactive">{text}</Box>;
const mono = (value: any) => value == null || value === '' ? muted('Not set') : <span className="mono">{String(value)}</span>;
const copyable = (value?: string, empty = 'Not set') => value ? <CopyToClipboard variant="inline" textToCopy={value} copyButtonAriaLabel="Copy" copySuccessText="Copied" copyErrorText="Could not copy"/> : muted(empty);

/** Deployment settings of each module, for clusters without the container control plane. */
export function SettingsServiceDetails({target}: IdeaAppLayoutProps & {target?: string}) {
    const context = AppContext.get();
    const service = context.getClusterSettingsService();
    const canDesktop = hasAccess(context, 'desktop-admin');
    const [cluster, setCluster] = useState<any>({});
    const [desktop, setDesktop] = useState<any>({});
    useEffect(() => {
        if (!canDesktop) return;
        let cancelled = false;
        service.getClusterSettings().then(value => {if (!cancelled) setCluster(value ?? {});}).catch(() => {});
        service.getVirtualDesktopSettings().then(value => {if (!cancelled) setDesktop(value ?? {});}).catch(() => {});
        return () => {cancelled = true;};
    }, [canDesktop, service]);
    const modules = [
        {name: 'cluster-manager', visible: hasAccess(context, 'cluster-admin')},
        {name: 'scheduler', visible: hasAccess(context, 'jobs-admin')},
        {name: 'virtual-desktop-controller', visible: canDesktop},
    ].filter(module => module.visible).map(module => ({...module, title: moduleTitle(module.name)}));
    const host = ConfigUtils.getInternalAlbUrl(cluster);
    const port = (kind: string) => dot.pick(`dcv_broker.${kind}_communication_port`, desktop);
    const brokerUrl = (kind: string) => host && port(kind) != null ? `${host}:${port(kind)}` : undefined;
    const provided = Utils.asBoolean(dot.pick('dcv_connection_gateway.certificate.provided', desktop), false);
    return <div className="admin-services"><SpaceBetween size="l">
        <p className="admin-muted">These are the deployment settings of each module, not a live inventory. Change capacity or restart services with the <Link external href={DOCS}>CLI runbooks</Link>.</p>
        {/* two-field cards sit side by side; the desktop card, with its broker groups, takes the full row */}
        <div className="admin-services__grid">{modules.map(module => {
            const info = service.getModuleInfo(module.name);
            const name = info?.name ?? module.name;
            return <div key={module.name} className={[target === module.title && 'admin-target', module.name === 'virtual-desktop-controller' && 'admin-services__wide'].filter(Boolean).join(' ') || undefined}><Container header={<Header variant="h2">{module.title}</Header>}>
                <SpaceBetween size="l">
                    <KeyValuePairs columns={3} items={[{label: 'Module', value: mono(name)}, {label: 'Module ID', value: mono(info?.module_id)}, {label: 'Version', value: mono(info?.version)}]}/>
                    {module.name === 'virtual-desktop-controller' && <>
                        <KeyValuePairs columns={3} items={[{type: 'group', title: 'Broker', items: [
                            {label: 'Client port', value: mono(port('client'))}, {label: 'Agent port', value: mono(port('agent'))}, {label: 'Gateway port', value: mono(port('gateway'))},
                        ]}, {type: 'group', title: 'Broker addresses', items: [
                            {label: 'Client URL', value: copyable(brokerUrl('client'), 'Host not set')},
                            {label: 'Agent URL', value: copyable(brokerUrl('agent'), 'Host not set')},
                            {label: 'Gateway URL', value: copyable(brokerUrl('gateway'), 'Host not set')},
                        ]}, {type: 'group', title: 'Gateway certificate', items: [
                            {label: 'Type', value: provided ? 'Custom' : 'Self-signed'},
                            ...(provided ? [{label: 'Domain', value: mono(dot.pick('dcv_connection_gateway.certificate.custom_dns_name', desktop))}] : []),
                            {label: 'Secret ARN', value: copyable(dot.pick('dcv_connection_gateway.certificate.certificate_secret_arn', desktop))},
                            {label: 'Private key secret ARN', value: copyable(dot.pick('dcv_connection_gateway.certificate.private_key_secret_arn', desktop))},
                        ]}]}/>
                    </>}
                </SpaceBetween>
            </Container></div>;
        })}</div>
    </SpaceBetween></div>;
}

export function ServicesPage(props: IdeaAppLayoutProps) {
    const context = AppContext.get();
    const authorized = (['cluster-admin', 'desktop-admin', 'jobs-admin'] as const).some(access => hasAccess(context, access));
    const [container, setContainer] = useState<boolean>();
    const [error, setError] = useState(false);
    // ?group=desktop|jobs|control-plane: the panel it names is marked, not only focused
    const [params] = useSearchParams();
    const target = SERVICE_GROUPS[params.get('group') ?? ''];
    useEffect(() => {
        if (!authorized) return;
        let cancelled = false;
        hasContainerControlPlane().then(value => { if (!cancelled) setContainer(value); }).catch(() => { if (!cancelled) setError(true); });
        return () => { cancelled = true; };
    }, [authorized]);
    return <IdeaAppLayout {...props} header={<Header variant="h1">Services</Header>} content={
        !authorized ? <Alert type="info">No services available.</Alert> : error ? <Alert type="error">Could not read service settings. Reload the page to try again.</Alert>
            : container === undefined ? <StatusIndicator type="loading">Loading service settings</StatusIndicator> : container ? <ClusterServices target={target}/> : <SettingsServiceDetails {...props} target={target}/>
    }/>;
}
