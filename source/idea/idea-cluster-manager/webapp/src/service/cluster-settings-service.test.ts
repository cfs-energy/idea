import ClusterSettingsService, {maintenanceBannerText, parseDashboardUrl} from './cluster-settings-service'
import {ClusterSettingsClient} from '../client'
import {initTestAppData} from '../test-support'
import maintenanceEndTimes from '../../../tests/fixtures/maintenance-end-times.json'

const GLOBAL_SETTINGS = {
    module_sets: {
        default: {
            'cluster': {module_id: 'cluster'},
            'shared-storage': {module_id: 'shared-storage'},
            'cluster-manager': {module_id: 'cluster-manager'}
        }
    }
}

const MODULE_SETTINGS: any = {
    'cluster': {locale: 'en_US', timezone: 'UTC', cluster_name: 'idea-test'},
    'shared-storage': {apps: {mount_dir: '/apps'}}
}

// clusterManagerSettings: the settings the API returns for cluster-manager, or an
// Error to make that one call reject.
function buildService(clusterManagerSettings: any): ClusterSettingsService {
    const client = {
        listClusterModules: () => Promise.resolve({
            listing: [{name: 'cluster-manager', module_id: 'cluster-manager', status: 'deployed'}]
        }),
        getModuleSettings: (request: any) => {
            if (request.module_id === 'global-settings') {
                return Promise.resolve({settings: GLOBAL_SETTINGS})
            }
            if (request.module_id === 'cluster-manager') {
                if (clusterManagerSettings instanceof Error) {
                    return Promise.reject(clusterManagerSettings)
                }
                return Promise.resolve({settings: clusterManagerSettings})
            }
            return Promise.resolve({settings: MODULE_SETTINGS[request.module_id]})
        }
    }
    return new ClusterSettingsService({clusterSettings: client as unknown as ClusterSettingsClient})
}

function customDashboard(settings: any): any {
    return {web_portal: {custom_dashboard: settings}}
}

describe('parseDashboardUrl', () => {
    it('accepts http and https', () => {
        expect(parseDashboardUrl('https://dashboard.example.com/view')?.href).toBe('https://dashboard.example.com/view')
        expect(parseDashboardUrl('http://dashboard.example.com/view')?.href).toBe('http://dashboard.example.com/view')
    })
    it('resolves a relative url against the portal', () => {
        const parsed = parseDashboardUrl('/grafana/d/cluster')
        expect(parsed).not.toBeNull()
        expect(parsed!.origin).toBe(window.location.origin)
    })
    it('rejects script-bearing schemes', () => {
        expect(parseDashboardUrl('javascript:alert(document.cookie)')).toBeNull()
        expect(parseDashboardUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
        expect(parseDashboardUrl('blob:https://dashboard.example.com/1234')).toBeNull()
    })
    it('rejects empty and unparsable values', () => {
        expect(parseDashboardUrl('')).toBeNull()
        expect(parseDashboardUrl('   ')).toBeNull()
        expect(parseDashboardUrl(undefined)).toBeNull()
        expect(parseDashboardUrl('http://[not-a-host')).toBeNull()
    })
})

describe('custom dashboard settings', () => {

    beforeEach(() => {
        initTestAppData()
    })

    it('is enabled when the flag is set and the url is embeddable', async () => {
        const service = buildService(customDashboard({
            enabled: true,
            title: 'Cluster Dashboard',
            url: 'https://dashboard.example.com/view'
        }))
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(true)
        expect(service.getCustomDashboardTitle()).toBe('Cluster Dashboard')
        expect(service.getCustomDashboard().url).toBe('https://dashboard.example.com/view')
    })

    it('stays disabled when the url is empty', async () => {
        const service = buildService(customDashboard({enabled: true, title: 'Cluster Dashboard', url: ''}))
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(false)
    })

    it('stays disabled when the url is not http(s)', async () => {
        const service = buildService(customDashboard({
            enabled: true,
            title: 'Cluster Dashboard',
            url: 'javascript:alert(document.cookie)'
        }))
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(false)
    })

    it('stays disabled when the flag is off', async () => {
        const service = buildService(customDashboard({
            enabled: false,
            title: 'Cluster Dashboard',
            url: 'https://dashboard.example.com/view'
        }))
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(false)
    })

    it('falls back to the default title when the settings block is absent', async () => {
        const service = buildService({})
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(false)
        expect(service.getCustomDashboardTitle()).toBe('Dashboard')
    })

    it('leaves the embed disabled and app initialization successful when the settings call fails', async () => {
        const service = buildService(new Error('access denied'))
        expect(await service.initialize()).toBe(true)
        expect(service.isCustomDashboardEnabled()).toBe(false)
        expect(service.getCustomDashboardTitle()).toBe('Dashboard')
    })
})

describe('maintenanceBannerText', () => {
    it.each(maintenanceEndTimes.valid)('renders the accepted timestamp %s at the expected instant', (ends_at, utc) => {
        const expected = maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: utc})
        expect(expected).toContain('Expected to end ')
        expect(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at})).toBe(expected)
    })

    it('reads an end time with no offset as UTC, as the setting is documented', () => {
        // Both spellings name the same instant, so both must render identically.
        expect(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: '2026-09-15T18:00:00'}))
            .toBe(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: '2026-09-15T18:00:00Z'}))
    })

    it('honors an explicit offset', () => {
        expect(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: '2026-09-15T14:00:00-04:00'}))
            .toBe(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: '2026-09-15T18:00:00Z'}))
    })

    // The settings API rejects these offsets because Moment cannot parse them.
    it.each(['2026-11-01T18:00+15:00', '2026-11-01T18:00-13:00', '2026-11-01T18:00+14:01', '2026-11-01T18:00-1201'])(
        'omits an end time with an offset outside -12:00..+14:00 (%s)', (ends_at) => {
            expect(maintenanceEndTimes.invalid).toContain(ends_at)
            expect(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at})).toBe('Closed.')
        })

    it('keeps the message when the end time cannot be parsed', () => {
        expect(maintenanceBannerText({enabled: true, message: 'Closed.', ends_at: 'next tuesday'})).toBe('Closed.')
    })

    it('falls back to a generic message when none is set', () => {
        expect(maintenanceBannerText({enabled: true, message: '', ends_at: ''}))
            .toBe('This cluster is undergoing maintenance.')
    })
})

describe('fetchMaintenance', () => {
    it('reads the three keys from the api', async () => {
        const service = buildService({maintenance: {enabled: true, message: 'Closed.', ends_at: '2026-09-15T18:00:00Z'}})
        expect(await service.initialize()).toBe(true)
        expect(await service.fetchMaintenance())
            .toEqual({enabled: true, message: 'Closed.', ends_at: '2026-09-15T18:00:00Z'})
    })

    it('leaves the banner as it was when the read fails', async () => {
        const service = buildService(new Error('access denied'))
        service.maintenance = {enabled: true, message: 'Closed.', ends_at: ''}
        // initialize() resolves the module set, which fetchMaintenance needs to find the module id.
        await service.initialize()
        expect(await service.fetchMaintenance()).toEqual({enabled: true, message: 'Closed.', ends_at: ''})
    })

    it('reports no window when the settings block is absent', async () => {
        const service = buildService({})
        expect(await service.initialize()).toBe(true)
        expect(await service.fetchMaintenance()).toEqual({enabled: false, message: '', ends_at: ''})
    })
})

it('makes the default maintenance end time a separate sentence', () => {
    expect(maintenanceBannerText({enabled: true, message: '', ends_at: '2026-09-15T18:00:00Z'}))
        .toMatch(/^This cluster is undergoing maintenance\. Expected to end .+\.$/)
})

it('rejects, and does not throw, when settings are read before they have loaded', async () => {
    let answer: Promise<any> | undefined
    expect(() => { answer = buildService({}).getModuleSettings('cluster-manager') }).not.toThrow()
    await expect(answer).rejects.toBeDefined()
})
