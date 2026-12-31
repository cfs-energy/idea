import React from 'react';
import {render, screen} from '@testing-library/react';
import {Button} from '../actions';

describe('Button with a disabled reason', () => {
    it('keeps the reason out of its name, reads it as the description, and stays focusable', () => {
        render(<Button disabled disabledReason="Stop the desktop first.">Resize</Button>);
        const button = screen.getByRole('button', {name: 'Resize'});
        expect(button).toHaveAccessibleDescription('Stop the desktop first.');
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).not.toBeDisabled();
    });
});
