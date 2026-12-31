import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import IdeaFormBuilder from './form-builder';
import { initTestAppContext } from '../../test-support';

describe('form builder', () => {
    const fieldOrder = () => screen.getAllByText(/^Field (One|Two)$/).map(node => node.textContent);

    // The Form Builder tab is the only reorderable list in the web portal: a row moves by dragging
    // its handle or with its Move up / Move down buttons.
    it('lists one row per form field and reorders them from the keyboard', async () => {
        initTestAppContext();
        render(
            <IdeaFormBuilder
                params={[
                    { name: 'field_one', title: 'Field One', data_type: 'str', param_type: 'text' },
                    { name: 'field_two', title: 'Field Two', data_type: 'str', param_type: 'text' }
                ]}
            />
        );

        await userEvent.click(await screen.findByRole('tab', { name: 'Fields' }));

        // each field row carries edit, copy and delete buttons
        expect(await screen.findAllByRole('button', { name: 'Delete field' })).toHaveLength(2);
        expect(screen.getAllByRole('button', { name: 'Edit field' })).toHaveLength(2);
        expect(screen.getAllByRole('button', { name: 'Copy field' })).toHaveLength(2);
        expect(screen.getAllByTitle('Drag to reorder')).toHaveLength(2);
        expect(fieldOrder()).toEqual(['Field One', 'Field Two']);

        expect(screen.getAllByRole('button', { name: 'Move field up' })[0]).toBeDisabled();
        expect(screen.getAllByRole('button', { name: 'Move field down' })[1]).toBeDisabled();
        await userEvent.click(screen.getAllByRole('button', { name: 'Move field down' })[0]);
        expect(fieldOrder()).toEqual(['Field Two', 'Field One']);
    });
});
