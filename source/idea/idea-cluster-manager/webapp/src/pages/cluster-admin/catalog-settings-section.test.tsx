import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {AppContext} from '../../common';
import {initTestAppContext} from '../../test-support';
import userEvent from '@testing-library/user-event';
import {SettingDefinition} from '../../client/data-model';
import CatalogSettingsSection, {backupRank, durationHelp, durationUnit, isTagList, listPriceShare, seconds, unitValue} from './catalog-settings-section';

const setting = (path: string, value_type: SettingDefinition['value_type'] = 'string', extra: Partial<SettingDefinition> = {}): SettingDefinition => ({
    key: `cluster.${path}`, module: 'cluster', path, group: 'network', section: 'Proxy', label: path.replace(/_/g, ' '), description: '',
    value_type, validation: {}, advanced: false, effect: 'runtime', ...extra,
});
const section = (settings: SettingDefinition[], values: any, editing = false) => render(<CatalogSettingsSection title="Proxy" settings={settings} values={{cluster: values}}
    moduleId={module => module} editing={editing} editDisabled={false} onEdit={() => {}} onEditingEnd={() => {}} onSaved={() => {}}/>);

it('folds three or more unset optional values behind one button beside the set ones', async () => {
    section([setting('http_proxy'), setting('https_proxy'), setting('no_proxy'), setting('ftp_proxy'), setting('region')], {region: 'us-east-1'});
    expect(screen.getByText('us-east-1')).toBeInTheDocument();
    expect(screen.queryByText('http proxy')).toBeNull();
    await userEvent.click(screen.getByRole('button', {name: '4 unset settings'}));
    expect(screen.getByText('http proxy')).toBeInTheDocument();
});

it('edits resource tags as a Key and a Value', async () => {
    const tags = setting('backups.tags', 'list');
    expect(isTagList(tags, ['Key=idea:BackupPlan,Value=idea-demo'])).toBe(true);
    expect(isTagList(setting('subnets', 'list'), ['subnet-1'])).toBe(false);
    section([tags], {backups: {tags: ['Key=idea:BackupPlan,Value=idea-demo']}}, true);
    expect(screen.getByRole('textbox', {name: 'Tag 1 key'})).toHaveValue('idea:BackupPlan');
    expect(screen.getByRole('textbox', {name: 'Tag 1 value'})).toHaveValue('idea-demo');
});

it('says in one line that nothing on a card is set, instead of a column of Not set', async () => {
    section([setting('http_proxy'), setting('https_proxy'), setting('no_proxy')], {});
    expect(screen.getByText('None of these 3 settings is set; the defaults apply.')).toBeInTheDocument();
    expect(screen.queryByText('Not set')).toBeNull();
    await userEvent.click(screen.getByRole('button', {name: '3 unset settings'}));
    expect(screen.getAllByText('Not set')).toHaveLength(3);
});

const vdc = (path: string, value_type: SettingDefinition['value_type'], label: string): SettingDefinition => ({
    key: `virtual-desktop-controller.${path}`, module: 'virtual-desktop-controller', path, group: 'desktop-lifecycle', section: 'Desktop policy', label, description: '',
    value_type, validation: {}, advanced: false, effect: 'runtime',
});
const card = (title: string, settings: SettingDefinition[], values: any, editing = false) => render(<CatalogSettingsSection title={title} settings={settings} values={values}
    moduleId={module => module} editing={editing} editDisabled={false} onEdit={() => {}} onEditingEnd={() => {}} onSaved={() => {}}/>);

it('reads and edits the compute node OS by name, the way the queue wizard offers it', async () => {
    const os: SettingDefinition = {...setting('compute_node_os'), key: 'scheduler.compute_node_os', module: 'scheduler', label: 'Compute node OS'};
    card('Job limits and placement', [os], {scheduler: {compute_node_os: 'amazonlinux2023'}});
    expect(screen.getByText('Amazon Linux 2023')).toBeInTheDocument();
    expect(screen.queryByText('amazonlinux2023')).toBeNull();
});

it('gives an EBS size in GiB, as every other desktop page does', () => {
    card('Desktop policy', [vdc('dcv_session.max_root_volume_memory', 'integer', 'Largest root volume (GB)')], {'virtual-desktop-controller': {dcv_session: {max_root_volume_memory: 1000}}});
    expect(screen.getByText('1,000', {selector: '.mono'}).parentElement).toHaveTextContent('1,000 GiB');
});

it('says a cleanup set to preview deletes nothing, instead of a plain On', () => {
    const settings = [vdc('dcv_session.stopped_session_cleanup.enabled', 'boolean', 'Stopped desktop cleanup'), vdc('dcv_session.stopped_session_cleanup.dry_run', 'boolean', 'Preview desktop cleanup')];
    card('Stopped desktop cleanup', settings, {'virtual-desktop-controller': {dcv_session: {stopped_session_cleanup: {enabled: true, dry_run: true}}}});
    expect(screen.getByLabelText('Stopped desktop cleanup on, preview only')).toHaveTextContent('On, preview only');
});

it('flags a default permission profile the profiles list does not have', async () => {
    initTestAppContext();
    vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: [{profile_id: 'admin_profile'}]} as any);
    card('Desktop policy', [vdc('dcv_session.default_profiles.owner', 'string', 'Owner permission profile'), vdc('dcv_session.default_profiles.admin', 'string', 'Administrator permission profile')],
        {'virtual-desktop-controller': {dcv_session: {default_profiles: {owner: 'owner_profile', admin: 'admin_profile'}}}});
    await waitFor(() => expect(screen.getAllByText('Not found')).toHaveLength(1));
    expect(screen.getByText('Not found').closest('.setting-editor')).toHaveTextContent('owner_profile');
});

it('orders Backup policy as each switch, its tags, its rule, then restore', () => {
    const backup = (module: string, path: string) => ({...setting(path), module, key: `${module}.${path}`});
    const order = [backup('cluster', 'backups.enable_restore'), backup('virtual-desktop-controller', 'vdi_host_backup.enabled'), backup('cluster', 'backups.backup_plan.rules.default.schedule_expression'),
        backup('cluster', 'backups.backup_plan.selection.tags'), backup('cluster', 'backups.enabled'), backup('virtual-desktop-controller', 'vdi_host_backup.backup_plan.selection.tags')]
        .sort((a, b) => backupRank(a) - backupRank(b)).map(item => item.key);
    expect(order).toEqual(['cluster.backups.enabled', 'cluster.backups.backup_plan.selection.tags', 'cluster.backups.backup_plan.rules.default.schedule_expression',
        'virtual-desktop-controller.vdi_host_backup.enabled', 'virtual-desktop-controller.vdi_host_backup.backup_plan.selection.tags', 'cluster.backups.enable_restore']);
});

it('shows fair-share score type, start score and penalty on the card, and folds only c1 and c2', async () => {
    const fair = (name: string, value_type: SettingDefinition['value_type'], label: string): SettingDefinition => ({
        key: `scheduler.job_provisioning.queue_mode.fair_share.${name}`, module: 'scheduler', path: `job_provisioning.queue_mode.fair_share.${name}`, group: 'job-placement', section: 'Fair share',
        label, description: '', value_type, validation: {}, advanced: true, effect: 'runtime',
    });
    card('Fair share', [fair('c1', 'number', 'C1'), fair('c2', 'number', 'C2'), fair('running_job_penalty', 'integer', 'Running job penalty'), fair('score_type', 'string', 'Score type'), fair('start_score', 'integer', 'Start score')],
        {scheduler: {job_provisioning: {queue_mode: {fair_share: {c1: 1, c2: 2, running_job_penalty: 15, score_type: 'linear', start_score: 100}}}}});
    // the fold holds c1 and c2 only: the penalty sits on the card with the score type and start score
    const folded = (label: string) => screen.getByText(label).closest('[id$="_content"]') != null;
    expect(folded('Running job penalty')).toBe(false);
    expect(folded('Start score')).toBe(false);
    expect(folded('C1')).toBe(true);
    expect(folded('C2')).toBe(true);
});

it('says a switched-off cleanup deletes nothing instead of listing thresholds as if they were live', () => {
    const cleanup = (path: string, value_type: SettingDefinition['value_type'], label: string) => setting(path, value_type, {label, section: 'Stopped desktop cleanup'});
    render(<CatalogSettingsSection title="Stopped desktop cleanup" settings={[cleanup('cleanup.enabled', 'boolean', 'Stopped desktop cleanup'), cleanup('cleanup.max_per_pass', 'integer', 'Max deletions per pass'),
        cleanup('cleanup.keep_tags', 'list', 'Never delete desktops tagged')]} values={{cluster: {cleanup: {enabled: false, max_per_pass: 25, keep_tags: ['keep']}}}}
        moduleId={module => module} editing={false} editDisabled={false} onEdit={() => {}} onEditingEnd={() => {}} onSaved={() => {}}/>);
    expect(screen.getByText('Off. Stopped desktops are not deleted.')).toBeInTheDocument();
    expect(screen.queryByText('Max deletions per pass')).toBeNull();
    expect(screen.getByText('Never delete desktops tagged')).toBeInTheDocument();
});

it('sets only the number of "80% of budget" as data', () => {
    const {container} = render(<>{unitValue('80% of budget')}</>);
    expect(container.querySelector('.mono')?.textContent).toBe('80%');
    expect(container.textContent).toBe('80% of budget');
});

it('edits a duration in the unit its read view shows', () => {
    expect([durationUnit(1800), durationUnit(43200), durationUnit(90), durationUnit(null)]).toEqual([60, 3600, 1, 1]);
    section([setting('web_terminal.idle_timeout_seconds', 'integer', {label: 'Terminal idle timeout (seconds)'})], {web_terminal: {idle_timeout_seconds: 1800}}, true);
    expect(screen.getByRole('spinbutton', {name: 'Terminal idle timeout'})).toHaveValue(30);
    expect(screen.getByText('minutes')).toBeInTheDocument();
});

it('keeps the unit a duration was opened in while it is retyped', () => {
    section([setting('web_terminal.idle_timeout_seconds', 'integer', {label: 'Terminal idle timeout (seconds)'})], {web_terminal: {idle_timeout_seconds: 1800}}, true);
    const field = screen.getByRole('spinbutton', {name: 'Terminal idle timeout'});
    for (const typed of ['', '6', '60', '600']) fireEvent.change(field, {target: {value: typed}});
    expect(field).toHaveValue(600);
    expect(screen.getByText('minutes')).toBeInTheDocument();
});

it('chooses the SES region from a list, not free text', () => {
    section([setting('ses.region', 'string', {key: 'cluster.ses.region', label: 'Region'})], {ses: {region: 'us-west-2'}}, true);
    expect(screen.queryByRole('textbox', {name: 'Region'})).toBeNull();
    expect(screen.getByText('us-west-2')).toBeInTheDocument();
});

it('names a duration default in the unit the field edits in', () => {
    expect(durationHelp('Close connections without user input. Default: 1800 seconds. Applies to new connections.')).toBe('Close connections without user input. Default: 30 minutes. Applies to new connections.');
    expect(durationHelp('Maximum connection lifetime. Default: 43200 seconds.')).toBe('Maximum connection lifetime. Default: 12 hours.');
    expect(durationHelp('Wait 90 seconds.')).toBe('Wait 90 seconds.');
});

it('spells out durations and the compute rate for a helpdesk reader', () => {
    expect([seconds(1800), seconds(43200), seconds(60), seconds(90)]).toEqual(['30 minutes', '12 hours', '1 minute', '90 seconds']);
    expect([listPriceShare(1), listPriceShare(0.72), listPriceShare(1.25)]).toEqual(['Full list price', '72% of list price', '125% of list price']);
});
