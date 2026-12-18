import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import JsonTree from './json-tree';

it('collapses strings longer than 45 characters until opened', async () => {
    const long = 'x'.repeat(60);
    render(<JsonTree value={{short: 'ok', long}} ariaLabel="Broker response"/>);
    expect(screen.getByText('"ok"')).toBeInTheDocument();
    const toggle = screen.getByRole('button', {expanded: false});
    expect(toggle).toHaveTextContent(`"${'x'.repeat(45)}…"`);
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveTextContent(`"${long}"`);
});
