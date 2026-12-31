import {render, screen} from '@testing-library/react';
import {usePhone} from './use-media';
import {mockViewport} from '../test-support';

const Probe = () => <span>{usePhone() ? 'phone' : 'wide'}</span>;

it.each([[375, 'phone'], [640, 'phone'], [641, 'wide'], [1440, 'wide']])('at %ipx reads as %s', (width, expected) => {
    const restore = mockViewport(width);
    render(<Probe/>);
    expect(screen.getByText(expected)).toBeInTheDocument();
    restore();
});
