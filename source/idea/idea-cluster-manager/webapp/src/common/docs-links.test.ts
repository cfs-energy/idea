import {DOCS_PAGES, DOCS_SITE, docsUrl} from './docs-links'

describe('docs-links', () => {
    it('maps a known page id to its docs URL', () => {
        expect(docsUrl('my-costs')).toBe('https://docs.idea-hpc.com/first-time-users/my-costs')
    })
    it('falls back to the site root for an unknown id', () => {
        expect(docsUrl('no-such-page')).toBe(DOCS_SITE + '/')
    })
    it('uses site-relative paths', () => {
        for (const path of Object.values(DOCS_PAGES)) expect(path.startsWith('/')).toBe(true)
    })
})
