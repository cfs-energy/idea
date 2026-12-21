import React, {useState} from 'react';
import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {vi} from 'vitest';
import {initTestAppContext} from '../../test-support';
import {SettingDefinition} from '../../client/data-model';
import SettingsTasks, {minutesText} from './settings-tasks';

const def = (key: string, value_type: SettingDefinition['value_type'], module = key.startsWith('virtual-desktop-controller') ? 'virtual-desktop-controller' : key.split('.')[0]): SettingDefinition => ({
    key, module, path: key.slice(module.length + 1), group: 'x', section: 'x', label: key, description: '', value_type, effect: 'runtime', advanced: false, validation: {required: false}, choices: [],
});
const catalog = [
    def('virtual-desktop-controller.dcv_session.allowed_sessions_per_user', 'integer'),
    def('virtual-desktop-controller.dcv_session.idle_autostop_delay', 'integer'),
    def('virtual-desktop-controller.dcv_session.idle_autostop_delay_max', 'integer'),
    def('cluster-manager.maintenance.enabled', 'boolean'),
    def('cluster-manager.web_portal.cost_ticker.enabled', 'boolean'),
    def('cluster-manager.notifications.email.enabled', 'boolean'),
    def('cluster.ses.enabled', 'boolean'),
];
function Harness({initial}: {initial: Record<string, any>}) {
    const [values, setValues] = useState(initial);
    return <SettingsTasks catalog={catalog} values={values} moduleId={module => module === 'virtual-desktop-controller' ? 'vdc' : module}
        link={group => ({href: `#/cluster/settings/${group}`, onFollow: () => undefined})}
        onSaved={(module, patch) => setValues(current => {
            const next = structuredClone(current);
            for (const [path, value] of Object.entries(patch)) {const parts = path.split('.'); const leaf = parts.pop()!; parts.reduce((node: any, part) => node[part] ??= {}, next[module])[leaf] = value;}
            return next;
        })}/>;
}
const initial = () => ({
    'virtual-desktop-controller': {dcv_session: {allowed_sessions_per_user: 5, idle_autostop_delay: 60, idle_autostop_delay_max: 240}},
    'cluster-manager': {maintenance: {enabled: false, message: '', ends_at: '2026-01-01T00:00:00Z'}, web_portal: {cost_ticker: {enabled: false}}, notifications: {email: {enabled: true}}},
    cluster: {ses: {enabled: false}},
});
function setup() {
    const context = initTestAppContext();
    const update = vi.spyOn(context.client().clusterSettings(), 'updateModuleSettings').mockResolvedValue({success: true, effects: {}});
    return update;
}

it('reads durations as people say them', () => {
    expect(minutesText(240)).toBe('4 hours');
    expect(minutesText(60)).toBe('1 hour');
    expect(minutesText(90)).toBe('90 minutes');
});

it('saves a switch the moment it flips, as a nested patch', async () => {
    const update = setup();
    render(<Harness initial={initial()}/>);
    await userEvent.click(screen.getByRole('switch', {name: 'Spend in the header'}));
    expect(update).toHaveBeenCalledWith({module_id: 'cluster-manager', settings: {web_portal: {cost_ticker: {enabled: true}}}});
    expect(await screen.findByText('Saved.')).toBeVisible();
    expect(screen.getByRole('switch', {name: 'Spend in the header'})).toBeChecked();
});

it('saves a number only when it changed and is a whole number', async () => {
    const update = setup();
    render(<Harness initial={initial()}/>);
    const field = screen.getByRole('spinbutton', {name: 'Desktops per person'});
    const save = screen.getByRole('button', {name: 'Save desktops per person'});
    expect(save).toBeDisabled();
    await userEvent.clear(field); await userEvent.type(field, '3');
    await userEvent.click(save);
    expect(update).toHaveBeenCalledWith({module_id: 'vdc', settings: {dcv_session: {allowed_sessions_per_user: 3}}});
    expect(screen.getByText(/People can choose up to 4 hours/)).toBeVisible();
});

it('turns the maintenance notice on only with a message, writing all three keys', async () => {
    const update = setup();
    render(<Harness initial={initial()}/>);
    await userEvent.click(screen.getByRole('switch', {name: 'Maintenance notice'}));
    expect(update).not.toHaveBeenCalled();
    const show = screen.getByRole('button', {name: 'Show notice'});
    expect(show).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', {name: 'Message people see'}), 'Upgrade tonight');
    await userEvent.click(show);
    expect(update).toHaveBeenCalledWith({module_id: 'cluster-manager', settings: {maintenance: {enabled: true, message: 'Upgrade tonight', ends_at: ''}}});
    expect(await screen.findByText(/Upgrade tonight/, {selector: 'q'})).toBeVisible();
});

it('says email is not sent while delivery is off, and leaves out what this admin cannot change', async () => {
    setup();
    render(<Harness initial={{'cluster-manager': initial()['cluster-manager'], cluster: {ses: {enabled: false}}}}/>);
    const row = screen.getByRole('heading', {name: 'Email notifications'}).closest('li')!;
    expect(within(row).getByText(/Nothing is sent until email delivery is set up/)).toBeVisible();
    expect(screen.queryByRole('spinbutton', {name: 'Desktops per person'})).toBeNull();
});
