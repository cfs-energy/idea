import {initTestAppContext} from '../test-support';

// The login guard and the logout hooks are applied to getClients(): a client missing from it would
// call the API signed out, and one listed twice would be guarded twice.
it('lists every client accessor exactly once', () => {
    const clients = initTestAppContext().client();
    const listed = clients.getClients();
    expect(new Set(listed).size).toBe(listed.length);
    const accessors = [clients.auth(), clients.accounts(), clients.schedulerAdmin(), clients.scheduler(), clients.clientErrors(), clients.fileBrowser(),
        clients.virtualDesktopAdmin(), clients.virtualDesktop(), clients.virtualDesktopUtils(), clients.virtualDesktopDCV(), clients.clusterSettings(),
        clients.analytics(), clients.terminal(), clients.myCosts(), clients.projects(), clients.emailTemplates()];
    expect(new Set(listed)).toEqual(new Set(accessors));
});
