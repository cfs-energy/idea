import {render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import Projects from './projects';
import {initTestAppContext} from '../../test-support';
import {AppContext} from '../../common';

const BEDROCK_ENABLE_LABEL = 'Allow Amazon Bedrock';
const TITLE_FIELD_DESCRIPTION = 'Members of these groups work in the project.';

const stubClusterManagerSettings = (context: AppContext, settings: any) => {
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue(settings);
    vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: []});
};

const renderProjectsPage = () => {
    render(
        <MemoryRouter>
            <Projects
                ideaPageId="projects"
                onPageChange={() => {}}
                sideNavHeader={{text: 'IDEA', href: '#/'}}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={() => {}}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );
};

describe('projects page bedrock controls', () => {

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('offers the bedrock controls when the cluster feature flag is on', async () => {
        const context = initTestAppContext();
        stubClusterManagerSettings(context, {
            bedrock: {
                enabled: true,
                model_ids: ['vendor.model-a', 'vendor.model-b']
            }
        });
        renderProjectsPage();
        await userEvent.click(await screen.findByRole('button', {name: 'Create project'}));
        expect(await screen.findByText(BEDROCK_ENABLE_LABEL)).toBeInTheDocument();
    });

    it('still renders the page when the settings lookup throws synchronously', async () => {
        // getModuleSettings reads globalSettings.module_sets before returning a promise, so on a
        // cluster whose config has not loaded it throws synchronously. A .catch() on the returned
        // promise never runs for that path, which took the whole page down rather than logging.
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockImplementation(() => {
            throw new TypeError("Cannot read properties of undefined (reading 'module_sets')");
        });
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: []});
        renderProjectsPage();
        await userEvent.click(await screen.findByRole('button', {name: 'Create project'}));
        expect(await screen.findByText(TITLE_FIELD_DESCRIPTION)).toBeInTheDocument();
        expect(screen.queryByText(BEDROCK_ENABLE_LABEL)).toBeNull();
    });

    it('renders no bedrock controls when the cluster feature flag is off', async () => {
        const context = initTestAppContext();
        stubClusterManagerSettings(context, {
            bedrock: {
                enabled: false,
                model_ids: ['vendor.model-a', 'vendor.model-b']
            }
        });
        renderProjectsPage();
        await userEvent.click(await screen.findByRole('button', {name: 'Create project'}));
        expect(await screen.findByText(TITLE_FIELD_DESCRIPTION)).toBeInTheDocument();
        expect(screen.queryByText(BEDROCK_ENABLE_LABEL)).toBeNull();
    });
});

describe('projects page bedrock usage column', () => {

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const withProjects = (context: AppContext, listing: any[]) => {
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({
            bedrock: {enabled: true, model_ids: ['vendor.model-a']}
        });
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: listing});
    };

    it('shows last 30 days tokens, cost and requests, and no per model breakdown', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-1',
            name: 'research',
            title: 'Research',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {
                window: 'last_30_days',
                invocations: 12,
                total_tokens: 34567,
                spend: {amount: 1.32, unit: 'USD'},
                by_user: [
                    {username: 'bob', total_tokens: 20000},
                    {username: 'alice', total_tokens: 14567}
                ],
                by_model: [
                    {model_id: 'us.anthropic.claude-opus-5', total_tokens: 20000},
                    {model_id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', total_tokens: 14567}
                ]
            }
        }]);
        renderProjectsPage();
        expect(await screen.findByText('34,567 tokens, $1.32 (30d)')).toBeInTheDocument();
        expect(await screen.findByText('12 requests in the last 30 days')).toBeInTheDocument();
        // The per model and per user breakdown belongs to the AI Usage page, not this column.
        expect(screen.queryByText(/20,000/)).toBeNull();
        expect(screen.queryByText(/14,567/)).toBeNull();
        expect(screen.queryByText('bob: 20,000')).toBeNull();
    });

    it('explains the column in a popover on its header, beside the sort button', async () => {
        const context = initTestAppContext();
        withProjects(context, [{project_id: 'p-1', name: 'research', title: 'Research', enabled: true, bedrock: {enabled: true, model_ids: ['vendor.model-a']}}]);
        renderProjectsPage();
        const header = await screen.findByRole('columnheader', {name: /AI usage/});
        await userEvent.setup().click(within(header).getByRole('button', {name: 'About AI usage'}));
        expect(screen.getByRole('dialog', {name: 'AI usage, last 30 days'})).toHaveTextContent(/Amazon Bedrock model invocation logging/);
    });

    it('reports an unpriced project as zero and an unreadable one as unavailable', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-8',
            name: 'priced',
            title: 'Priced',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {window: 'last_30_days', invocations: 1, total_tokens: 10, spend: {amount: 0, unit: 'USD'}}
        }, {
            project_id: 'p-9',
            name: 'unpriced',
            title: 'Unpriced',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {window: 'last_30_days', invocations: 1, total_tokens: 20, spend_is_unavailable: true}
        }]);
        renderProjectsPage();
        expect(await screen.findByText('10 tokens, $0 (30d)')).toBeInTheDocument();
        expect(await screen.findByText('20 tokens, cost unavailable')).toBeInTheDocument();
    });

    it('reports no usage for a bedrock project that has not been used', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-2',
            name: 'quiet',
            title: 'Quiet',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']}
        }]);
        renderProjectsPage();
        expect(await screen.findByText('No usage recorded')).toBeInTheDocument();
    });

    it('reports a failed usage read instead of claiming no usage', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-6',
            name: 'unreadable',
            title: 'Unreadable',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {is_unavailable: true}
        }]);
        renderProjectsPage();
        expect(await screen.findByText('Usage unavailable')).toBeInTheDocument();
        expect(screen.queryByText('No usage recorded')).toBeNull();
    });

    it('does not claim no usage when idea is not managing invocation logging', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({
            bedrock: {
                enabled: true,
                model_ids: ['vendor.model-a'],
                invocation_logging: {manage_configuration: false}
            }
        });
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({
            listing: [{
                project_id: 'p-7',
                name: 'quiet',
                title: 'Quiet',
                enabled: true,
                bedrock: {enabled: true, model_ids: ['vendor.model-a']}
            }]
        });
        renderProjectsPage();
        expect(await screen.findByText('Not collected')).toBeInTheDocument();
        expect(screen.queryByText('No usage recorded')).toBeNull();
    });

    it('renders nothing for a project without bedrock', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-3',
            name: 'plain',
            title: 'Plain',
            enabled: true
        }]);
        renderProjectsPage();
        expect(await screen.findByText('Plain')).toBeInTheDocument();
        expect(screen.queryByText('No usage recorded')).toBeNull();
    });

    it('pluralizes a single request', async () => {
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-4',
            name: 'once',
            title: 'Once',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {window: 'last_30_days', invocations: 1, total_tokens: 42}
        }]);
        renderProjectsPage();
        expect(await screen.findByText('1 request in the last 30 days')).toBeInTheDocument();
    });

    it('reports usage recorded in the previous month while it is inside the window', async () => {
        // On the first of a month, a project last used 11 days earlier read as unused while the
        // column asked for the calendar month.
        const context = initTestAppContext();
        withProjects(context, [{
            project_id: 'p-10',
            name: 'lastmonth',
            title: 'Last Month',
            enabled: true,
            bedrock: {enabled: true, model_ids: ['vendor.model-a']},
            bedrock_usage: {
                window: 'last_30_days',
                invocations: 2,
                total_tokens: 2153,
                spend: {amount: 0.41, unit: 'USD'},
                by_model: [{model_id: 'us.amazon.nova-pro-v1:0', total_tokens: 2153}]
            }
        }]);
        renderProjectsPage();
        expect(await screen.findByText('2,153 tokens, $0.41 (30d)')).toBeInTheDocument();
        expect(screen.queryByText('No usage recorded')).toBeNull();
    });

    it('does not render the column at all when the cluster feature flag is off', async () => {
        // the column definitions are built per render, so a default-off cluster
        // sees exactly the pre-feature table.
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({
            bedrock: {enabled: false}
        });
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({
            listing: [{
                project_id: 'p-5',
                name: 'plain',
                title: 'Plain',
                enabled: true,
                bedrock: {enabled: true, model_ids: ['vendor.model-a']},
                bedrock_usage: {window: 'last_30_days', invocations: 3, total_tokens: 99}
            }]
        });
        renderProjectsPage();
        expect(await screen.findByText('Plain')).toBeInTheDocument();
        expect(screen.queryByText(/AI usage/i)).toBeNull();
        expect(screen.queryByText('99 tokens, cost unavailable')).toBeNull();
    });
});


describe('update project form prefill', () => {

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const BEDROCK_PROJECT = {
        project_id: 'p-1',
        name: 'research',
        title: 'Research',
        enabled: true,
        bedrock: {
            enabled: true,
            model_ids: ['vendor.model-a']
        }
    };

    const openUpdateFormFor = async (project: any) => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({
            bedrock: {enabled: true, model_ids: ['vendor.model-a', 'vendor.model-b']}
        });
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [project]});
        renderProjectsPage();
        await screen.findByText(project.title);
        // select the row, then open the update form from the actions menu
        await userEvent.click(document.querySelector('input[type="radio"]') as HTMLElement);
        await userEvent.click(await screen.findByRole('button', {name: /Actions/i}));
        await userEvent.click(await screen.findByText('Edit project'));
        return await screen.findByText(BEDROCK_ENABLE_LABEL);
    };

    it('carries bedrock enabled through from the project being edited', async () => {
        // the form addresses nested params by their dotted name. without an explicit
        // entry the toggle reads as its default, false, and submitting the form to
        // change anything else switches bedrock off and clears the model list.
        await openUpdateFormFor(BEDROCK_PROJECT);

        const toggle = document.querySelector(
            'input[type="checkbox"][name="bedrock.enabled"], [data-testid="bedrock.enabled"] input'
        ) as HTMLInputElement | null;
        const toggles = Array.from(
            document.querySelectorAll('input[type="checkbox"]')
        ) as HTMLInputElement[];
        const anyChecked = (toggle?.checked ?? false) || toggles.some((t) => t.checked);
        expect(anyChecked).toBe(true);
    });

    it('leaves bedrock off for a project that does not have it', async () => {
        await openUpdateFormFor({
            project_id: 'p-2',
            name: 'plain',
            title: 'Plain',
            enabled: true
        });

        const toggles = Array.from(
            document.querySelectorAll('input[type="checkbox"]')
        ) as HTMLInputElement[];
        expect(toggles.some((t) => t.checked)).toBe(false);
    });
});

describe('editing a project', () => {
    afterEach(() => vi.restoreAllMocks());

    it('saves a project whose stored code the current rule would refuse', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({});
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'p-1', name: 'ab', title: 'Marker Project', description: 'marker', ldap_groups: ['group-a'], enabled: true}]} as any);
        const update = vi.spyOn(context.client().projects(), 'updateProject').mockResolvedValue({project: {}} as any);
        renderProjectsPage();
        const user = userEvent.setup();
        await screen.findByText('Marker Project');
        await user.click(screen.getAllByRole('radio')[0]);
        await user.click(screen.getByRole('button', {name: 'Actions'}));
        await user.click(await screen.findByText('Edit project'));
        await screen.findByDisplayValue('ab');
        const buttons = screen.getAllByRole('button', {name: /^(Save changes)$/});
        await user.click(buttons[buttons.length - 1]);
        await vi.waitFor(() => expect(update).toHaveBeenCalled());
        expect(update.mock.calls[0][0].project?.name).toBe('ab');
    });
});

describe('project actions', () => {
    afterEach(() => vi.restoreAllMocks());
    const project = {project_id: 'p-1', name: 'research', title: 'Research', enabled: true, tags: [{key: 'team', value: 'hpc'}]};
    const setup = () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({});
        const list = vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [project]} as any);
        return {projects: context.client().projects(), list};
    };
    const select = async () => userEvent.click(within((await screen.findByText('Research')).closest('tr')!).getByRole('radio'));
    const pick = async (name: string) => {
        await userEvent.click(screen.getByRole('button', {name: 'Actions'}));
        await userEvent.click(await screen.findByRole('menuitem', {name}));
    };

    it('hides Actions once a refetch has cleared the row', async () => {
        const {projects, list} = setup();
        vi.spyOn(projects, 'disableProject').mockResolvedValue({} as any);
        renderProjectsPage();
        await select();
        expect(screen.getByRole('button', {name: 'Actions'})).toBeEnabled();
        await pick('Disable project');
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole('button', {name: 'Actions'})).toBeNull());
    });

    it('says when tags were not saved and keeps the draft open', async () => {
        const {projects} = setup();
        const update = vi.spyOn(projects, 'updateProject').mockRejectedValue({message: 'denied'});
        renderProjectsPage();
        await select();
        await pick('Update tags');
        const dialog = within(screen.getByRole('dialog'));
        await userEvent.click(dialog.getByRole('button', {name: 'Submit'}));
        await waitFor(() => expect(update).toHaveBeenCalledWith({project: {project_id: 'p-1', tags: [{key: 'team', value: 'hpc'}]}}));
        expect(await dialog.findByText('Tags were not saved: denied')).toBeInTheDocument();
        expect(dialog.getByDisplayValue('hpc')).toBeInTheDocument();
    });
});

describe('budget cell', () => {
    it('reads spend of limit and the share on one line, with the forecast only when it crosses the limit', async () => {
        const {render, screen} = await import('@testing-library/react');
        const {BudgetCell} = await import('./projects');
        const usd = (amount: number) => ({amount, unit: 'USD'});
        const {rerender} = render(<BudgetCell budget={{budget_name: 'b', actual_spend: usd(25200), budget_limit: usd(40000), forecasted_spend: usd(29736)} as any}/>);
        expect(screen.getByText('63%')).toBeInTheDocument();
        expect(screen.getByText('$25,200', {exact: false})).toBeInTheDocument();
        expect(screen.queryByText(/over the limit/)).not.toBeInTheDocument();
        expect(screen.queryByText(/for budget/)).not.toBeInTheDocument();
        rerender(<BudgetCell budget={{budget_name: 'b', actual_spend: usd(33600), budget_limit: usd(30000), forecasted_spend: usd(39648)} as any}/>);
        // past the limit the line leads with the overrun; the forecast is named as the AWS Budgets one, not the Costs pace
        expect(screen.getByText(/^Over by/).textContent).toBe('Over by $3,600 · AWS Budgets forecast $39,648');
        expect(screen.getByText(/^Over by/)).toHaveClass('admin-budget__forecast--over');
        expect(screen.getByText('112%')).toBeInTheDocument();
        rerender(<BudgetCell budget={{budget_name: 'b', actual_spend: usd(28000), budget_limit: usd(30000), forecasted_spend: usd(39648)} as any}/>);
        expect(screen.getByText(/over the limit/).textContent).toBe('AWS Budgets forecast $39,648, over the limit');
        // a forecast alone is a warning; the danger tone is for spend already past the limit
        expect(screen.getByText(/over the limit/)).not.toHaveClass('admin-budget__forecast--over');
    });
});
