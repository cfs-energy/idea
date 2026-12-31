import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import JobTemplatesService, {STORAGE_KEY} from './job-templates-service';

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

/** An indexedDB that holds the local-db v1 job_templates store an earlier release wrote. */
function earlierReleaseDatabase(templates: object[] | null) {
    const request = (result: unknown) => {
        const r: any = {result};
        queueMicrotask(() => r.onsuccess?.());
        return r;
    };
    const db = {
        objectStoreNames: {contains: (name: string) => templates != null && name === 'job_templates'},
        transaction: () => ({objectStore: () => ({getAll: () => request(templates)})}),
        close: vi.fn(),
    };
    const open = vi.fn(() => {
        const r: any = {result: db, transaction: {abort: vi.fn()}};
        queueMicrotask(() => (templates == null ? (r.onupgradeneeded?.(), r.onerror?.()) : r.onsuccess?.()));
        return r;
    });
    vi.stubGlobal('indexedDB', {open});
    return open;
}

it('saves, lists, updates and deletes templates in localStorage', async () => {
    earlierReleaseDatabase(null);
    const service = new JobTemplatesService({});

    const created = await service.createJobTemplate({title: 'cfd', description: 'first', template_data: '#PBS -N cfd'});
    expect(created.id).toBeTruthy();
    expect(await service.listJobTemplates()).toEqual([created]);

    const updated = await service.updateJobTemplate({id: created.id, title: 'cfd v2', template_data: ''});
    expect(updated).toMatchObject({id: created.id, title: 'cfd v2', description: 'first', template_data: '#PBS -N cfd', created_on: created.created_on});
    expect(await service.getJobTemplate(created.id!)).toEqual(updated);

    // a second service on the same origin reads what the first one saved
    expect(await new JobTemplatesService({}).listJobTemplates()).toEqual([updated]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({[created.id!]: updated});

    expect(await service.deleteJobTemplate(created.id!)).toBe(true);
    await expect(service.getJobTemplate(created.id!)).rejects.toMatchObject({errorCode: 'JOB_TEMPLATE_NOT_FOUND'});
    await expect(service.updateJobTemplate({id: 'missing', template_data: 'x'})).rejects.toMatchObject({errorCode: 'JOB_TEMPLATE_NOT_FOUND'});
    await expect(service.updateJobTemplate({template_data: 'x'})).rejects.toMatchObject({errorCode: 'INVALID_PARAMS'});
});

it('copies the templates an earlier release kept in IndexedDB, once', async () => {
    const old = {id: 'a1', title: 'old', template_data: '#PBS -N old', created_on: 1, updated_on: 2};
    const open = earlierReleaseDatabase([old]);

    expect(await new JobTemplatesService({}).listJobTemplates()).toEqual([old]);
    expect(open).toHaveBeenCalledWith('local-db', 1);

    // a template deleted after the copy is not copied back
    await new JobTemplatesService({}).deleteJobTemplate('a1');
    expect(await new JobTemplatesService({}).listJobTemplates()).toEqual([]);
    expect(open).toHaveBeenCalledTimes(1);
});

it('tries the copy again after the old database failed to open, keeping what was saved meanwhile', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('indexedDB', {open: () => {
        const r: any = {error: new Error('backing store')};
        queueMicrotask(() => r.onerror?.());
        return r;
    }});
    const created = await new JobTemplatesService({}).createJobTemplate({title: 'new', template_data: 'x'});

    const old = {id: 'a1', title: 'old', template_data: '#PBS -N old', created_on: 1, updated_on: 2};
    const open = earlierReleaseDatabase([old]);
    expect(await new JobTemplatesService({}).listJobTemplates()).toEqual(expect.arrayContaining([old, created]));
    await new JobTemplatesService({}).listJobTemplates();
    expect(open).toHaveBeenCalledTimes(1);
});
