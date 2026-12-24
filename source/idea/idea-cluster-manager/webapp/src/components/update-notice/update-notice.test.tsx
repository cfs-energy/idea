import {render, screen} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

const page = (bundle: string) => `<!DOCTYPE html><html><head><script type="module" crossorigin src="./static/js/index.${bundle}.js"></script></head><body></body></html>`;

beforeEach(() => {
    vi.resetModules(); // each test starts with a page that has not been told yet
    document.head.innerHTML = '<script type="module" src="./static/js/index.aaa111.js"></script>';
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('offers a reload and stays until dismissed', async () => {
    const {toast} = await import('../../ui');
    const info = vi.spyOn(toast, 'info').mockReturnValue('id');
    const {notifyPortalUpdate} = await import('./index');
    notifyPortalUpdate();
    const [content, options] = info.mock.calls[0];
    expect(options).toMatchObject({autoClose: false});
    render(content as React.ReactElement);
    expect(screen.getByText(/A new version of the portal is available/)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Reload'})).toBeInTheDocument();
});

it('tells an open tab once when the served page names a new bundle', async () => {
    vi.useFakeTimers();
    const {toast} = await import('../../ui');
    const info = vi.spyOn(toast, 'info').mockReturnValue('id');
    let served = page('aaa111');
    const fetchMock = vi.fn(async () => new Response(served));
    vi.stubGlobal('fetch', fetchMock);
    const {watchForPortalUpdate, notifyPortalUpdate} = await import('./index');
    const stop = watchForPortalUpdate();

    // same release: nothing to say
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual([window.location.pathname, {cache: 'no-store', credentials: 'same-origin'}]);
    expect(info).not.toHaveBeenCalled();

    // a burst of focus right after a check asks nothing more
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // a release ships: the next focus past the gap finds it
    served = page('bbb222');
    await vi.advanceTimersByTimeAsync(61 * 1000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);

    // watching stops, and the service worker path cannot repeat it
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    window.dispatchEvent(new Event('focus'));
    notifyPortalUpdate();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
    stop();
});

it('says nothing when the page cannot be read', async () => {
    vi.useFakeTimers();
    const {toast} = await import('../../ui');
    const info = vi.spyOn(toast, 'info').mockReturnValue('id');
    const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response('upgrading', {status: 503}))
        .mockRejectedValueOnce(new TypeError('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const {watchForPortalUpdate} = await import('./index');
    const stop = watchForPortalUpdate();
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalled();
    stop();
});
