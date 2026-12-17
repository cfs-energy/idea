import {render, screen} from '@testing-library/react';
import {MemoryRouter, Route, Routes, useLocation} from 'react-router-dom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {LandingPage, resolveLandingPath} from './landing-page';
import {initTestAppContext} from '../test-support';

const Location = () => <output>{useLocation().pathname}</output>;
const open = () => render(<MemoryRouter initialEntries={['/']}><Routes>
    <Route path="/" element={<LandingPage/>}/><Route path="*" element={<Location/>}/>
</Routes></MemoryRouter>);

afterEach(() => vi.restoreAllMocks());

it('redirects to the configured cluster landing page', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'user-a'});
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({web_portal: {default_landing_page: 'files'}});
    open();
    expect(await screen.findByText('/home/file-browser')).toBeInTheDocument();
});

it('prefers the signed-in user override', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'user-a', landing_page: 'my-costs'});
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({web_portal: {default_landing_page: 'files'}});
    open();
    expect(await screen.findByText('/costs')).toBeInTheDocument();
});

it('opens Home when neither the user nor the cluster chose a landing page', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'user-a'});
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({});
    open();
    expect(await screen.findByText('/home')).toBeInTheDocument();
});

it('falls back to Home when landing settings cannot be loaded', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'getUser').mockRejectedValue(new Error('Unavailable'));
    vi.spyOn(context.getClusterSettingsService(), 'getModuleSettings').mockResolvedValue({});
    open();
    expect(await screen.findByText('/home')).toBeInTheDocument();
});

it('has no Home breadcrumb pointing to the portal root in any page', () => {
    const pages = import.meta.glob('../pages/**/*.tsx', {query: '?raw', import: 'default', eager: true});
    for (const [path, source] of Object.entries(pages)) {
        if (path.includes('.test.')) continue;
        expect(source, path).not.toMatch(/\{\s*text:\s*['"]Home['"],\s*href:\s*['"]#\/?['"]/);
    }
});

describe('a reports landing choice with no dashboard', () => {
    it('goes to Home instead of an empty page', () => {
        expect(resolveLandingPath('reports', undefined, false)).toBe('/home');
        expect(resolveLandingPath('reports', 'files', false)).toBe('/home/file-browser');
        expect(resolveLandingPath('reports', undefined, true)).toBe('/home/custom-dashboard');
    });
});
