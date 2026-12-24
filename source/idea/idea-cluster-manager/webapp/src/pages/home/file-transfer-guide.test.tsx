import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {vi} from 'vitest';
import FileTransferGuide from './file-transfer-guide';

const props = {host: 'login.example.com', username: 'sam', onDownloadKey: vi.fn(), pemLoading: false, ppkLoading: false};

it('walks FileZilla as numbered steps with the settings in copy wells', async () => {
    render(<FileTransferGuide app="filezilla" {...props}/>);
    const steps = screen.getAllByRole('heading', {level: 4}).map(heading => heading.textContent);
    expect(steps).toEqual(['Download FileZilla', 'Download your key file', 'Add your cluster to FileZilla', 'Connect and copy files']);
    expect(screen.getByText('login.example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Copy host'})).toBeInTheDocument();
    expect(screen.getByText(/Choose/, {selector: 'p'})).toBeInTheDocument();
    expect(screen.getByText('Drag files between the panes to copy them.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/below options|Always Trust this Host|drag & drop/);
    await userEvent.setup().click(screen.getByRole('button', {name: /Key file for Windows/}));
    expect(props.onDownloadKey).toHaveBeenCalledWith('ppk');
});

it('says WinSCP is Windows only and points at the .ppk key', () => {
    render(<FileTransferGuide app="winscp" {...props}/>);
    expect(screen.getByText('WinSCP is only available on Windows. Use FileZilla on a Mac or Linux.')).toBeInTheDocument();
    expect(screen.getByText('the .ppk file from step 2')).toBeInTheDocument();
});
