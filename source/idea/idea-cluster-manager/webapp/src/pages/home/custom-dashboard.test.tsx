import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import CustomDashboard from './custom-dashboard';
import {initTestAppContext} from '../../test-support';

vi.mock('../../components/navbar', () => ({default: () => null}));

it('uses the configured dashboard title as the page heading while navigation stays Dashboards', async () => {
    const context = initTestAppContext();
    const service = context.getClusterSettingsService();
    service.customDashboard = {enabled: true, title: 'Engineering overview', url: 'https://reports.example.org/view'};
    vi.spyOn(service, 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
    render(<MemoryRouter initialEntries={['/home/custom-dashboard']}><CustomDashboard
        ideaPageId="reports" onPageChange={() => {}}
        sideNavHeader={{text: 'IDEA', href: '#/'}} sideNavItems={[]} onSideNavChange={() => {}}
        onFlashbarChange={() => {}} flashbarItems={[]}/></MemoryRouter>);
    expect(await screen.findByRole('heading', {name: 'Engineering overview', level: 1})).toBeInTheDocument();
    expect(screen.queryByRole('heading', {name: 'Dashboards', level: 1})).not.toBeInTheDocument();
    expect(screen.getByLabelText('Breadcrumbs')).toHaveTextContent('DashboardsEngineering overview');
});

it('does not show setting names to someone with no dashboard', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'isCustomDashboardEnabled').mockReturnValue(false);
    vi.spyOn(context.getClusterSettingsService(), 'getCustomDashboard').mockReturnValue({} as any);
    render(<MemoryRouter initialEntries={['/home/custom-dashboard']}><CustomDashboard
        ideaPageId="custom-dashboard" onPageChange={() => {}}
        sideNavHeader={{text: 'IDEA', href: '#/'}} sideNavItems={[]} onSideNavChange={() => {}}
        onFlashbarChange={() => {}} flashbarItems={[]}/></MemoryRouter>);
    expect(await screen.findByRole('heading', {name: 'No reports dashboard yet'})).toBeInTheDocument();
    expect(screen.queryByText(/cluster-manager/)).toBeNull();
});
