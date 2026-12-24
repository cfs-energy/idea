import {fireEvent, render, screen} from '@testing-library/react';
import {expect, it, vi} from 'vitest';
import {initTestAppContext} from '../../test-support';
import UploadDialog from './upload-dialog';

it('says why and frees the dialog when the sign-in cannot be renewed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(initTestAppContext().auth(), 'getAccessToken').mockRejectedValue(new Error('expired'));
    render(<UploadDialog visible={true} cwd="/home/testuser" endpoint={cwd => cwd} onClose={() => {}} onUploaded={() => {}}/>);
    fireEvent.change(document.querySelector('input[type=file]')!, {target: {files: [new File(['x'], 'run.log')]}});
    fireEvent.click(screen.getByRole('button', {name: 'Upload'}));
    expect(await screen.findByText(/sign-in could not be renewed/)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Upload'})).toBeEnabled();
});
