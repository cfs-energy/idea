import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

// cluster-manager's web_portal.py renders build/index.html as a Jinja2 template and
// substitutes these two variables. The whole portal bootstrap depends on Vite leaving
// the inline classic script byte-intact, so the build asserts it rather than trusting it.
export const JINJA_APP_INIT_PLACEHOLDER = '{{ app_init_data }}'
export const JINJA_CSP_NONCE_PLACEHOLDER = '{{ csp_nonce }}'

const REQUIRED_PLACEHOLDERS = [JINJA_APP_INIT_PLACEHOLDER, JINJA_CSP_NONCE_PLACEHOLDER]
const JINJA_TAG_OPENERS = ['{%', '{#']

function countOccurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1
}

/** Returns a description of the problem, or null when index.html is still a safe Jinja2 template:
 * only the expected app_init_data and csp_nonce placeholders, each appearing once. */
export function checkJinjaPlaceholder(html: string): string | null {
    for (const placeholder of REQUIRED_PLACEHOLDERS) {
        const count = countOccurrences(html, placeholder)
        if (count !== 1) {
            return `expected exactly 1 "${placeholder}", found ${count}`
        }
    }
    const expressions = countOccurrences(html, '{{')
    if (expressions !== REQUIRED_PLACEHOLDERS.length) {
        return `expected exactly ${REQUIRED_PLACEHOLDERS.length} Jinja expressions ("{{"), found ${expressions}`
    }
    for (const opener of JINJA_TAG_OPENERS) {
        const count = countOccurrences(html, opener)
        if (count !== 0) {
            return `expected no Jinja "${opener}" sequences, found ${count}`
        }
    }
    return null
}

/** Fails `npm run build` if the emitted index.html stops being renderable by web_portal.py, e.g. a
 * future Vite version starts minifying or externalizing the inline script. */
export function jinjaPlaceholderGuard(): Plugin {
    let indexHtml = ''
    return {
        name: 'idea:jinja-placeholder-guard',
        apply: 'build',
        configResolved(config) {
            indexHtml = resolve(config.root, config.build.outDir, 'index.html')
        },
        closeBundle() {
            const problem = checkJinjaPlaceholder(readFileSync(indexHtml, 'utf-8'))
            if (problem !== null) {
                throw new Error(
                    `${indexHtml} is no longer a valid Jinja2 template for cluster-manager web_portal.py: ${problem}`
                )
            }
        }
    }
}
