import React from 'react';
import {render, screen} from '@testing-library/react';
import {KeyValue} from './key-value';

describe('KeyValue', () => {
    it('uses the kit label and value, mono for sizes and money, a dash when empty', () => {
        const {container} = render(<>
            <KeyValue title="Cost" value={{amount: 12.5, unit: 'USD'}} type="amount"/>
            <KeyValue title="Memory" value={{value: 4, unit: 'gib'}} type="memory"/>
            <KeyValue title="Owner" value="kim"/>
            <KeyValue title="Notes" value=""/>
        </>);
        expect(container.querySelectorAll('.ui-kv__label')).toHaveLength(4);
        expect(screen.getByText('Memory').nextElementSibling).toHaveClass('ui-kv__value--mono');
        expect(screen.getByText('Cost').nextElementSibling).toHaveClass('ui-kv__value--mono');
        expect(screen.getByText('Memory').nextElementSibling).toHaveTextContent('4 GiB');
        expect(screen.getByText('Owner').nextElementSibling).not.toHaveClass('ui-kv__value--mono');
        expect(screen.getByText('Notes').nextElementSibling).toHaveTextContent('—');
    });
});
