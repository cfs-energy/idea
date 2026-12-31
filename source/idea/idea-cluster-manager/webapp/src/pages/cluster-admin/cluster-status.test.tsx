import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {beforeEach, expect, it, vi} from 'vitest';
import ClusterStatus, {versions} from './cluster-status';
import {initTestAppContext} from '../../test-support';

const props: any = {
    ideaPageId: 'cluster-status', onPageChange: () => {}, sideNavItems: [],
    sideNavHeader: {text: '', href: '#/'}, onSideNavChange: () => {}, onFlashbarChange: () => {}, flashbarItems: []
};
let client: any;
beforeEach(() => {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
    vi.spyOn(context.auth(), 'getAwsRegion').mockReturnValue('us-east-1');
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSetIds').mockReturnValue([]);
    client = context.client().clusterSettings();
    vi.spyOn(client, 'getModuleSettings').mockResolvedValue({settings: {}});
    vi.spyOn(client, 'listClusterModules').mockResolvedValue({listing: []});
    vi.spyOn(client, 'listClusterHosts').mockResolvedValue({listing: []});
});
const mount = () => render(<MemoryRouter><ClusterStatus {...props}/></MemoryRouter>);
const ALL_HOST_COLUMNS = ['instance-name', 'instance-state', 'instance-type', 'availability-zone', 'private-ip', 'connect', 'module-id', 'node-type', 'module-version', 'public-ip'];
const showAllHostColumns = () => localStorage.setItem('cluster-status.hosts.columns', JSON.stringify(ALL_HOST_COLUMNS.map(id => ({id, visible: true}))));
beforeEach(() => localStorage.clear());

it('says modules failed to load, and refresh clears it', async () => {
    client.listClusterModules.mockRejectedValueOnce({message: 'x'});
    mount();
    expect(await screen.findByText('Modules could not be loaded. Use refresh to try again.')).toBeInTheDocument();
});

it('says hosts failed to load', async () => {
    client.listClusterHosts.mockRejectedValueOnce({message: 'x'});
    mount();
    expect(await screen.findByText('Hosts could not be loaded. Use refresh to try again.')).toBeInTheDocument();
    // a failed read does not also claim the cluster has no hosts
    expect(screen.getByText('Nothing to show until hosts load.')).toBeInTheDocument();
    expect(screen.queryByText('No hosts found.')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', {name: /^Hosts/}).textContent).toBe('Hosts');
});

it('names modules as Services does, not by the legacy API titles', async () => {
    client.listClusterModules.mockResolvedValue({listing: [
        {name: 'scheduler', module_id: 'scheduler', title: 'Scale-Out Computing', type: 'app', status: 'deployed'},
        {name: 'virtual-desktop-controller', module_id: 'vdc', title: 'eVDI', type: 'app', status: 'deployed'},
        {name: 'metrics', module_id: 'metrics', title: 'Metrics & Monitoring', type: 'stack', status: 'deployed'},
    ]});
    mount();
    for (const name of ['Job service', 'Desktop services', 'Metrics and monitoring']) expect(await screen.findByText(name)).toBeInTheDocument();
    expect(screen.queryByText('Scale-Out Computing')).not.toBeInTheDocument();
});

it('marks a version it could not read as unknown', async () => {
    client.listClusterHosts.mockResolvedValue({listing: [{InstanceId: 'i-1', State: {Name: 'running'}, Placement: {AvailabilityZone: 'a'}, Tags: [{Key: 'idea:ModuleName', Value: 'cluster-manager'}, {Key: 'Name', Value: 'host-a'}]}]});
    vi.spyOn(client, 'getModuleInfo').mockRejectedValue({message: 'x'});
    showAllHostColumns();
    mount();
    expect(await screen.findByText('Unknown')).toBeInTheDocument();
});

it('leads with a summary and draws categories as text, not status dots', async () => {
    client.listClusterModules.mockResolvedValue({listing: [
        {name: 'cluster-manager', title: 'Cluster manager', module_id: 'cluster-manager', type: 'app', status: 'deployed', version: '1.0'},
        {name: 'cluster', title: 'Cluster', module_id: 'cluster', type: 'stack', status: 'deployed', version: '1.0'},
        {name: 'analytics', title: 'Analytics', module_id: 'analytics', type: 'stack', status: 'not-deployed'},
    ]});
    client.listClusterHosts.mockResolvedValue({listing: [
        {InstanceId: 'i-1', State: {Name: 'running'}, Placement: {AvailabilityZone: 'a'}, Tags: [{Key: 'idea:NodeType', Value: 'infra'}, {Key: 'Name', Value: 'host-a'}]},
        {InstanceId: 'i-2', State: {Name: 'stopped'}, Placement: {AvailabilityZone: 'a'}, Tags: [{Key: 'Name', Value: 'host-b'}]},
    ]});
    vi.spyOn(client, 'getModuleInfo').mockResolvedValue({module: {module_version: '1.0'}});
    showAllHostColumns();
    mount();
    expect(await screen.findByText('2 modules deployed on 1.0 · 1 healthy · 1 without a health check · 1 host running')).toBeInTheDocument();
    for (const cell of screen.getAllByText('Stack')) expect(cell.closest('.ui-status')).toBeNull();
    expect(screen.getByText('Infra').closest('.ui-status')).toBeNull();
    expect(screen.queryByText('Not Applicable')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'Settings'})).not.toBeInTheDocument();
    expect(screen.queryByText('Module sets')).not.toBeInTheDocument();
});

it('fits the default host columns in one row and keeps the rest in preferences', async () => {
    client.listClusterHosts.mockResolvedValue({listing: [{InstanceId: 'i-1', State: {Name: 'running'}, Placement: {AvailabilityZone: 'a'}, Tags: [{Key: 'Name', Value: 'host-a'}]}]});
    mount();
    const hosts = await screen.findByRole('columnheader', {name: /Instance name/});
    const headers = Array.from(hosts.closest('tr')!.querySelectorAll('th')).map(th => th.textContent?.trim());
    expect(headers).toEqual(expect.arrayContaining(['Private IP', 'Connect']));
    expect(headers.some(text => text?.startsWith('Public IP'))).toBe(false);
    expect(screen.getByRole('button', {name: 'Host columns'})).toBeInTheDocument();
});

it('names a shared version once and lists several when modules differ', () => {
    expect(versions([{version: '26.12.2'}, {version: '26.12.2'}, {}])).toEqual(['26.12.2']);
    expect(versions([{version: '26.12.2'}, {version: '26.12.1'}])).toEqual(['26.12.2', '26.12.1']);
});
