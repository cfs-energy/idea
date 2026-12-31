import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {Constants} from './common/constants';
import {initTestAppData} from './test-support';

// The worker is a message-only token broker. This drives its listeners the way a page does:
// postMessage with a MessageChannel port, answer on the port.
describe('service worker', () => {
    const listeners: Record<string, (event: any) => void> = {};
    const claim = vi.fn().mockResolvedValue(undefined);
    const skipWaiting = vi.fn();
    let add: ReturnType<typeof vi.spyOn>;

    const send = (data: unknown) => new Promise<any>(resolve => {
        const port = {postMessage: resolve};
        listeners.message({data, ports: [port]});
    });

    beforeAll(async () => {
        // jsdom has a window, so the logger looks for the page's app data; a real worker has neither
        initTestAppData();
        (self as any).clients = {claim};
        (self as any).skipWaiting = skipWaiting;
        add = vi.spyOn(self, 'addEventListener').mockImplementation(((type: string, listener: any) => {
            listeners[type] = listener;
        }) as any);
        await import('./service-worker');
    });
    afterAll(() => {
        add.mockRestore();
        delete (self as any).clients;
        delete (self as any).skipWaiting;
    });

    it('has no fetch handler: it never intercepts page traffic', () => {
        expect(Object.keys(listeners).sort()).toEqual(['activate', 'message']);
    });

    it('claims open tabs when it activates', () => {
        const waitUntil = vi.fn();
        listeners.activate({waitUntil});
        expect(claim).toHaveBeenCalledOnce();
        expect(waitUntil).toHaveBeenCalledWith(claim.mock.results[0].value);
    });

    it('refuses an auth endpoint on another origin', async () => {
        expect(await send({type: Constants.ServiceWorker.IDEA_AUTH_INIT, options: {authEndpoint: 'https://evil.example/cluster-manager/api/v1/Auth.InitiateAuth'}})).toEqual({status: false});
    });

    it('accepts its own origin, and reports signed out with no tokens', async () => {
        const authEndpoint = `${self.location.origin}/cluster-manager/api/v1/Auth.InitiateAuth`;
        expect(await send({type: Constants.ServiceWorker.IDEA_AUTH_INIT, options: {authEndpoint, defaultLogLevel: 3}})).toEqual({status: true});
        expect(await send({type: Constants.ServiceWorker.IDEA_AUTH_IS_LOGGED_IN})).toEqual({status: false});
        expect((await send({type: Constants.ServiceWorker.IDEA_AUTH_TOKEN_CLAIMS})).error).toBeDefined();
    });

    it('answers an API call made with no session as expired, without a network call', async () => {
        const fetched = vi.spyOn(globalThis, 'fetch');
        const reply = await send({type: Constants.ServiceWorker.IDEA_API_INVOCATION, options: {
            url: `${self.location.origin}/cluster-manager/api/v1/Auth.GetUser`, request: {header: {namespace: 'Auth.GetUser', request_id: '1'}, payload: {}}, isPublic: false
        }});
        expect(reply.response).toMatchObject({success: false, error_code: 'AUTH_TOKEN_EXPIRED'});
        expect(fetched).not.toHaveBeenCalled();
        fetched.mockRestore();
    });

    it('skips waiting when asked and ignores message types it does not know', () => {
        listeners.message({data: {type: Constants.ServiceWorker.SKIP_WAITING}});
        expect(skipWaiting).toHaveBeenCalledOnce();
        const port = {postMessage: vi.fn()};
        listeners.message({data: {type: 'IDEA.HttpFetch', options: {url: '/x', options: {}}}, ports: [port]});
        expect(port.postMessage).not.toHaveBeenCalled();
    });
});
