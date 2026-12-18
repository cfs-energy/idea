import React from 'react';
import {render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {ALL_EDITOR_THEMES, CodeEditor} from '../code-editor';
import {jsonProblem} from '../code-editor-json';

describe('jsonProblem', () => {
    it('finds the line and column where JSON stops parsing', () => {
        expect(jsonProblem('{"a": 1}')).toBeNull();
        expect(jsonProblem('   ')).toBeNull();
        expect(jsonProblem('{\n  "a": 1,\n  oops\n}')).toMatchObject({line: 3, column: 3});
        // V8 gives no position for an unexpected token: the parse tree finds it
        expect(jsonProblem('{"a": }')).toEqual({message: "Unexpected token '}'", line: 1, column: 7});
    });
});

describe('CodeEditor', () => {
    it('lists a JSON syntax error in the errors pane', async () => {
        const user = userEvent.setup();
        render(<CodeEditor language="json" value={'{"a": }'} ariaLabel="Form parameters as JSON"/>);
        const errors = await screen.findByRole('button', {name: 'Errors: 1'});
        await user.click(errors);
        expect(errors).toHaveAttribute('aria-expanded', 'true');
        expect(within(screen.getByRole('region', {name: 'Errors'})).getByRole('button')).toHaveTextContent('Ln 1, Col 7');
    });

    it('sets wrap and theme in the preferences dialog', async () => {
        const user = userEvent.setup();
        const changes: unknown[] = [];
        render(<CodeEditor language="sh" value="echo hi" themes={ALL_EDITOR_THEMES} onPreferencesChange={({detail}) => changes.push(detail)}/>);
        await user.click(screen.getByRole('button', {name: 'Preferences'}));
        const dialog = screen.getByRole('dialog', {name: 'Preferences'});
        expect(within(dialog).getAllByRole('option')).toHaveLength(15);
        await user.click(within(dialog).getByRole('checkbox', {name: 'Wrap lines'}));
        await user.selectOptions(within(dialog).getByRole('combobox', {name: 'Theme'}), 'Monokai');
        await user.click(within(dialog).getByRole('button', {name: 'Confirm'}));
        expect(changes).toEqual([{wrapLines: true, theme: 'monokai'}]);
        expect(screen.queryByRole('dialog', {name: 'Preferences'})).toBeNull();
    });

    it('shows a value that arrives while the editor is still loading', async () => {
        const {rerender, container} = render(<CodeEditor language="sh" value="first"/>);
        rerender(<CodeEditor language="sh" value="second"/>);
        await waitFor(() => expect(container.querySelector('.cm-content')).toHaveTextContent('second'));
    });
});
