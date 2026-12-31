import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {HpcUpdateQueueProfile} from './update-queue-profile';
import UpdateHpcLicense from './update-hpc-license';
import UpdateHpcApplication from './update-hpc-application';
import {initTestAppContext} from '../../test-support';

// these pages used to render nothing when their record failed to load, and the application
// wizard only logged a failed save to the console
const layout: any = {ideaPageId: 'x', flashbarItems: [], sideNavItems: [], sideNavHeader: {text: 'x', href: '#'},
    onPageChange: () => {}, onSideNavChange: () => {}, onFlashbarChange: () => {}};

describe('HPC edit pages when the server fails', () => {
    it('says the queue profile could not be loaded, and retries', async () => {
        const admin = initTestAppContext().client().schedulerAdmin();
        const get = vi.spyOn(admin, 'getQueueProfile').mockRejectedValue(new Error('Access denied'));
        const navigate = vi.fn();
        render(<MemoryRouter><HpcUpdateQueueProfile {...layout} location={{pathname: '/soca/queues/update', search: '?id=qp-1'}} navigate={navigate}/></MemoryRouter>);
        expect(await screen.findByText('The queue profile could not be loaded')).toBeInTheDocument();
        expect(screen.getByText(/Access denied/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Try again'}));
        expect(get).toHaveBeenCalledTimes(2);
        await userEvent.click(await screen.findByRole('button', {name: 'Back to queues'}));
        expect(navigate).toHaveBeenCalledWith('/soca/queues');
    });

    it('says the license resource could not be loaded', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleId').mockReturnValue('scheduler');
        vi.spyOn(context.getClusterSettingsService(), 'getClusterHomeDir').mockReturnValue('/apps/cluster');
        const admin = context.client().schedulerAdmin();
        vi.spyOn(admin, 'getHpcLicenseResource').mockRejectedValue(new Error('Not found'));
        render(<MemoryRouter initialEntries={['/soca/licenses/update?name=ansys_lic_cfd']}><UpdateHpcLicense {...layout}/></MemoryRouter>);
        expect(await screen.findByText('The license could not be loaded')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Back to licenses'})).toBeInTheDocument();
    });

    it('says the application could not be loaded', async () => {
        const admin = initTestAppContext().client().schedulerAdmin();
        vi.spyOn(admin, 'getHpcApplication').mockRejectedValue(new Error('Gone'));
        render(<MemoryRouter initialEntries={['/soca/applications/update?id=app-1']}><UpdateHpcApplication {...layout}/></MemoryRouter>);
        expect(await screen.findByText('The submission form could not be loaded')).toBeInTheDocument();
    });

    it('says no record was named, with the way back and no retry, when the link carries no id', async () => {
        const admin = initTestAppContext().client().schedulerAdmin();
        const get = vi.spyOn(admin, 'getHpcApplication');
        render(<MemoryRouter initialEntries={['/soca/applications/update']}><UpdateHpcApplication {...layout}/></MemoryRouter>);
        expect(await screen.findByText('No submission form was named in this link.')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Back to submission forms'})).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
        expect(get).not.toHaveBeenCalled();
    });

    it('says a missing license does not exist instead of offering a retry', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleId').mockReturnValue('scheduler');
        vi.spyOn(context.getClusterSettingsService(), 'getClusterHomeDir').mockReturnValue('/apps/cluster');
        vi.spyOn(context.client().schedulerAdmin(), 'getHpcLicenseResource').mockRejectedValue({errorCode: 'HPC_LICENSE_NOT_FOUND', message: 'license not found'});
        render(<MemoryRouter initialEntries={['/soca/licenses/update?name=ansys_lic_cfd']}><UpdateHpcLicense {...layout}/></MemoryRouter>);
        expect(await screen.findByText('There is no license ansys_lic_cfd.')).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
    });

    it('shows a failed application save on the step instead of only in the console', async () => {
        const context = initTestAppContext();
        const admin = context.client().schedulerAdmin();
        vi.spyOn(admin, 'getHpcApplication').mockResolvedValue({application: {
            application_id: 'app-1', title: 'Solver', job_script_type: 'jinja2', job_script_interpreter: 'pbs', job_script_template: '#!/bin/bash',
            projects: [{project_id: 'p1'}], form_template: {sections: [{params: [{name: 'cpus', title: 'CPUs', param_type: 'text', data_type: 'int'}]}]}
        }} as any);
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'p1', name: 'p1', title: 'P1'}]} as any);
        vi.spyOn(admin, 'updateHpcApplication').mockRejectedValue(new Error('Title is already used'));
        render(<MemoryRouter initialEntries={['/soca/applications/update?id=app-1']}><UpdateHpcApplication {...layout}/></MemoryRouter>);
        await userEvent.click(await screen.findByRole('button', {name: 'Next'}));
        await userEvent.click(await screen.findByRole('button', {name: 'Next'}));
        await screen.findByRole('heading', {name: /Name and share it/});
        await userEvent.click(screen.getByRole('button', {name: 'Save submission form'}));
        expect(await screen.findByText('Title is already used')).toBeInTheDocument();
    });

    it('links the first step to the reserved parameter names in the documentation', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: []} as any);
        render(<MemoryRouter initialEntries={['/soca/applications/create']}><UpdateHpcApplication {...layout}/></MemoryRouter>);
        // the form builder is heavy to mount; give it time on a loaded runner
        const link = await screen.findByRole('link', {name: /Reserved parameter names/}, {timeout: 5000});
        expect(link.getAttribute('href')).toMatch(/^https:\/\/docs\.idea-hpc\.com\/.*#reserved-parameter-names$/);
        expect(link).toHaveAttribute('target', '_blank');
    });
});
