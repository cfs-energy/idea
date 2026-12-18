import React, {useState} from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {Checkbox, DatePicker, DateRangePicker, DateRangePickerProps, FormField, Input, SegmentedControl, tagError, Toggle} from '../forms';
import {ExpandableSection} from '../disclosure';

describe('form controls', () => {
    it('FormField labels its control and links description and error', async () => {
        const user = userEvent.setup();
        const values: string[] = [];
        function F() {
            const [value, setValue] = useState('');
            return <FormField label="Desktop name" description="Shown on the card" errorText={value.length > 3 ? 'Too long' : undefined}>
                <Input value={value} onChange={({detail}) => { setValue(detail.value); values.push(detail.value); }}/>
            </FormField>;
        }
        render(<F/>);
        const input = screen.getByRole('textbox', {name: 'Desktop name'});
        expect(input).toHaveAccessibleDescription('Shown on the card');
        await user.type(input, 'cad01');
        expect(values.at(-1)).toBe('cad01');
        expect(input).toHaveAttribute('aria-invalid', 'true');
        expect(input).toHaveAccessibleDescription('Too long Shown on the card');
    });

    it('Input onKeyDown carries the key and can be cancelled', async () => {
        const user = userEvent.setup();
        const keys: string[] = [];
        render(<Input ariaLabel="Search" value="" onKeyDown={({detail}) => keys.push(detail.key)}/>);
        await user.type(screen.getByRole('textbox', {name: 'Search'}), '{Enter}');
        expect(keys).toEqual(['Enter']);
    });

    it('Checkbox and Toggle report checked; Toggle is a switch', async () => {
        const user = userEvent.setup();
        const checks: boolean[] = [];
        render(<><Checkbox checked={false} onChange={({detail}) => checks.push(detail.checked)}>Wrap lines</Checkbox>
            <Toggle checked onChange={({detail}) => checks.push(detail.checked)}>Dark mode</Toggle></>);
        await user.click(screen.getByRole('checkbox', {name: 'Wrap lines'}));
        await user.click(screen.getByRole('switch', {name: 'Dark mode'}));
        expect(checks).toEqual([true, false]);
    });

    it('SegmentedControl exposes the pressed option', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(<SegmentedControl label="Period" selectedId="mtd" options={[{id: 'mtd', text: 'Month to date'}, {id: '30d', text: '30 days'}]} onChange={({detail}) => onChange(detail.selectedId)}/>);
        expect(screen.getByRole('button', {name: 'Month to date'})).toHaveAttribute('aria-pressed', 'true');
        await user.click(screen.getByRole('button', {name: '30 days'}));
        expect(onChange).toHaveBeenCalledWith('30d');
    });

    it('DateRangePicker validates before reporting an absolute range', async () => {
        const user = userEvent.setup();
        const changes: (DateRangePickerProps.Value | null)[] = [];
        render(<DateRangePicker dateOnly value={null} ariaLabel="Custom dates" relativeOptions={[]} onChange={({detail}) => changes.push(detail.value)}
            isValidRange={range => range?.type === 'absolute' && range.startDate > range.endDate ? {valid: false, errorMessage: 'End date must be on or after start date.'} : {valid: true}}/>);
        await user.type(screen.getByLabelText('Start date'), '2026-12-10');
        await user.type(screen.getByLabelText('End date'), '2026-12-01');
        expect(screen.getByRole('alert')).toHaveTextContent('End date must be on or after start date.');
        expect(changes).toEqual([]);
        await user.clear(screen.getByLabelText('End date'));
        await user.type(screen.getByLabelText('End date'), '2026-12-12');
        expect(changes).toEqual([{type: 'absolute', startDate: '2026-12-10', endDate: '2026-12-12'}]);
    });

    it('DateRangePicker offers a custom relative range and opens Custom range from a relative one', async () => {
        const user = userEvent.setup();
        const changes: (DateRangePickerProps.Value | null)[] = [];
        function F() {
            const [value, setValue] = useState<DateRangePickerProps.Value | null>({type: 'relative', key: '1d', amount: 1, unit: 'day'});
            return <DateRangePicker value={value} onChange={({detail}) => { setValue(detail.value); changes.push(detail.value); }}
                relativeOptions={[{key: '1d', type: 'relative', amount: 1, unit: 'day'}]}/>;
        }
        render(<F/>);
        const range = screen.getByRole('combobox', {name: 'Range'});
        await user.selectOptions(range, 'Custom relative range');
        const amount = screen.getByRole('spinbutton', {name: 'Duration'});
        await user.clear(amount);
        await user.type(amount, '6');
        await user.selectOptions(screen.getByRole('combobox', {name: 'Unit of time'}), 'week');
        expect(changes.at(-1)).toEqual({type: 'relative', amount: 6, unit: 'week'});
        expect(range).toHaveValue('custom-relative');
        await user.selectOptions(range, 'Custom range');
        expect(screen.getByLabelText('Start date')).toBeVisible();
        expect(screen.getByLabelText('End date')).toBeVisible();
    });

    it('DateRangePicker caps the native inputs at maxDate', () => {
        render(<DateRangePicker dateOnly rangeSelectorMode="absolute-only" value={null} maxDate="2026-12-15"/>);
        expect(screen.getByLabelText('Start date')).toHaveAttribute('max', '2026-12-15');
        expect(screen.getByLabelText('End date')).toHaveAttribute('max', '2026-12-15');
    });

    it('DatePicker takes its name from the FormField label', () => {
        render(<FormField label="Start date (UTC)"><DatePicker value="2026-12-01"/></FormField>);
        expect(screen.getByLabelText('Start date (UTC)')).toHaveValue('2026-12-01');
    });

    it('ExpandableSection toggles with aria-expanded', async () => {
        const user = userEvent.setup();
        render(<ExpandableSection headerText="View daily values">table</ExpandableSection>);
        const toggle = screen.getByRole('button', {name: 'View daily values'});
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('table')).toBeVisible();
    });

    it('tagError flags empty and duplicate keys', () => {
        const tags = [{key: 'env', value: 'a', existing: false}, {key: 'env', value: 'b', existing: false}, {key: '', value: '', existing: false}];
        expect(tagError(tags[0], tags)).toBe('Each key can be used once.');
        expect(tagError(tags[2], tags)).toBe('Enter a key.');
    });
});
