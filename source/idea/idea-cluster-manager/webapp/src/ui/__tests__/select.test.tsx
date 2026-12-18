import React, {useState} from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {Multiselect, Select, SelectProps} from '../select';
import {FormField} from '../forms';

const OPTIONS = [{label: 'Apple', value: 'a'}, {label: 'Banana', value: 'b', disabled: true}, {label: 'Cherry', value: 'c'}, {label: 'Date', value: 'd'}];

function Harness({onChange = () => {}, filteringType}: {onChange?: (option: SelectProps.Option) => void; filteringType?: 'auto'}) {
    const [selected, setSelected] = useState<SelectProps.Option | null>(null);
    return <FormField label="Fruit"><Select options={OPTIONS} selectedOption={selected} filteringType={filteringType}
        onChange={({detail}) => { setSelected(detail.selectedOption); onChange(detail.selectedOption); }}/></FormField>;
}

describe('Select', () => {
    it('is labelled by its form field and opens with ArrowDown', async () => {
        const user = userEvent.setup();
        render(<Harness/>);
        const trigger = screen.getByRole('button', {name: 'Fruit'});
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        trigger.focus();
        await user.keyboard('{ArrowDown}');
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('listbox')).toHaveFocus();
    });

    it('moves past disabled options and chooses with Enter, returning focus', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(<Harness onChange={onChange}/>);
        const trigger = screen.getByRole('button', {name: 'Fruit'});
        trigger.focus();
        await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
        expect(onChange).toHaveBeenCalledWith(expect.objectContaining({value: 'c'}));
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveTextContent('Cherry');
    });

    it('jumps by typed letter, ends with End, and Escape closes without choosing', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(<Harness onChange={onChange}/>);
        screen.getByRole('button', {name: 'Fruit'}).focus();
        await user.keyboard('{ArrowDown}d');
        expect(screen.getByRole('option', {name: 'Date'}).className).toContain('active');
        await user.keyboard('{Home}');
        expect(screen.getByRole('option', {name: 'Apple'}).className).toContain('active');
        await user.keyboard('{End}{Escape}');
        expect(onChange).not.toHaveBeenCalled();
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(screen.getByRole('button', {name: 'Fruit'})).toHaveFocus();
    });

    it('filters options as you type when filteringType is auto', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(<Harness onChange={onChange} filteringType="auto"/>);
        await user.click(screen.getByRole('button', {name: 'Fruit'}));
        await user.keyboard('che');
        expect(screen.getAllByRole('option')).toHaveLength(1);
        await user.keyboard('{Enter}');
        expect(onChange).toHaveBeenCalledWith(expect.objectContaining({value: 'c'}));
    });
});

describe('Multiselect', () => {
    it('toggles options with Space, stays open, and removes a token', async () => {
        const user = userEvent.setup();
        const changes: string[][] = [];
        function M() {
            const [selected, setSelected] = useState<readonly SelectProps.Option[]>([]);
            return <Multiselect ariaLabel="Fruits" options={OPTIONS} selectedOptions={selected} onChange={({detail}) => {
                setSelected(detail.selectedOptions);
                changes.push(detail.selectedOptions.map(o => o.value!));
            }}/>;
        }
        render(<M/>);
        screen.getByRole('button', {name: 'Fruits'}).focus();
        await user.keyboard('{ArrowDown} {ArrowDown} ');
        expect(changes.at(-1)).toEqual(['a', 'c']);
        expect(screen.getByRole('listbox')).toHaveAttribute('aria-multiselectable', 'true');
        await user.keyboard('{Escape}');
        await user.click(screen.getByRole('button', {name: 'Remove Apple'}));
        expect(changes.at(-1)).toEqual(['c']);
    });
});
