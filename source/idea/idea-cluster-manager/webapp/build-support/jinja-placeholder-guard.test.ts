import indexHtml from '../index.html?raw'
import {
    JINJA_APP_INIT_PLACEHOLDER,
    JINJA_CSP_NONCE_PLACEHOLDER,
    checkJinjaPlaceholder
} from './jinja-placeholder-guard'

const VALID_MINIMAL = `${JINJA_CSP_NONCE_PLACEHOLDER}${JINJA_APP_INIT_PLACEHOLDER}`

describe('jinja placeholder guard', () => {
    // the source template is what Vite copies into build/; if it ever loses a
    // placeholder the built file cannot have it either
    it('accepts the index.html this repo ships', () => {
        expect(checkJinjaPlaceholder(indexHtml)).toBeNull()
    })

    it('rejects a build that dropped a placeholder', () => {
        expect(checkJinjaPlaceholder(indexHtml.replace(JINJA_APP_INIT_PLACEHOLDER, ''))).toContain('found 0')
        expect(checkJinjaPlaceholder(indexHtml.replace(JINJA_CSP_NONCE_PLACEHOLDER, ''))).toContain('found 0')
    })

    it('rejects a build that duplicated a placeholder', () => {
        const doubled = indexHtml.replace(
            JINJA_APP_INIT_PLACEHOLDER,
            `${JINJA_APP_INIT_PLACEHOLDER}${JINJA_APP_INIT_PLACEHOLDER}`
        )
        expect(checkJinjaPlaceholder(doubled)).toContain('found 2')
    })

    // anything else Jinja would evaluate is a render-time failure or an injection point
    it('rejects a stray Jinja expression', () => {
        expect(checkJinjaPlaceholder(`<p>{{ other }}</p>${VALID_MINIMAL}`)).toContain(
            'expected exactly 2 Jinja expressions'
        )
    })

    it('rejects Jinja statement and comment tags', () => {
        expect(checkJinjaPlaceholder(`{% if x %}${VALID_MINIMAL}`)).toContain('"{%"')
        expect(checkJinjaPlaceholder(`{# note #}${VALID_MINIMAL}`)).toContain('"{#"')
    })
})
