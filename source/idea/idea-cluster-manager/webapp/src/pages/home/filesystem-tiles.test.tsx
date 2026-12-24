import {buildTiles, tileTitle} from './filesystem-tiles';
import {initTestAppContext} from '../../test-support';

const SETTINGS = {
    security_group_id: 'sg-1',
    apps: {provider: 'fsx_netapp_ontap', title: 'Apps', mount_dir: '/apps', scope: ['cluster'], fsx_netapp_ontap: {file_system_id: 'fs-ontap'}},
    data: {provider: 'fsx_netapp_ontap', title: 'Home', mount_dir: '/data', scope: ['cluster'], fsx_netapp_ontap: {file_system_id: 'fs-ontap'}},
    scratch: {provider: 'fsx_lustre', title: 'Scratch', mount_dir: '/scratch', scope: ['project'], fsx_lustre: {file_system_id: 'fs-lustre'}},
    lab: {provider: 'efs', title: 'Lab', mount_dir: '/lab', scope: ['project'], efs: {file_system_id: 'fs-efs'}}
};

const quota = (target: string, used: number, limit: number | null, qtree = '') =>
    ({target, volume: target, qtree, used_bytes: used, files: 1, limit_bytes: limit, measured_at: 1});

beforeEach(() => initTestAppContext());

it('makes a tile per mounted file system you can use, with your quota and cost share', () => {
    const costs = {currency: 'USD', state: 'ready', current: {storage: [
        {filesystem: 'fs-ontap', amount: 31.4}, {filesystem: 'fs-lustre', amount: 2}
    ]}} as any;
    const tiles = buildTiles(SETTINGS, '/data/home/sam', [quota('data', 40, 100), quota('data', 5, null, 'q1')], costs);

    // lab is project-scoped and holds nothing of yours, so it is not offered
    expect(tiles.map(tile => tile.name)).toEqual(['apps', 'data', 'scratch']);
    const [apps, home, scratch] = tiles;
    // the home tile opens your home folder, the qtree row is not counted twice
    expect(home).toMatchObject({path: '/data/home/sam', usedBytes: 40, limitBytes: 100, monthly: 31.4});
    // one file system behind two entries: its share is shown once, on the one you have a quota on
    expect([apps.path, apps.monthly, apps.usedBytes]).toEqual(['/apps', undefined, undefined]);
    expect(scratch).toMatchObject({path: '/scratch', monthly: 2});
});

it('shows nothing before the settings arrive', () => {
    expect(buildTiles(null, '', [], undefined)).toEqual([]);
});

it('says why a tile has no cost of its own', () => {
    const costs = {currency: 'USD', state: 'ready', current: {storage: [{filesystem: 'fs-ontap', amount: 31.4}]}} as any;
    const tiles = buildTiles(SETTINGS, '/data/home/sam', [quota('data', 40, 100), quota('scratch', 1, null)], costs);
    expect(tiles.map(tile => [tile.name, tile.costNote])).toEqual([
        ['apps', 'Cost shown on Home'], ['data', undefined], ['scratch', 'Billed to projects']
    ]);
    // nothing is claimed before the cost report arrives
    expect(buildTiles(SETTINGS, '/data/home/sam', [], undefined).every(tile => tile.costNote == null)).toBe(true);
});

it('reads a configured title in sentence case, without the storage prefix', () => {
    expect(tileTitle('Shared Storage - Apps')).toBe('Shared apps');
    expect(tileTitle('Scratch (Lustre)')).toBe('Scratch (Lustre)');
    expect(tileTitle('Shared Storage - EFS')).toBe('Shared EFS');
});
