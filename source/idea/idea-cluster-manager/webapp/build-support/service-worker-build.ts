import { resolve } from 'node:path'
import { build, type Plugin } from 'vite'

/**
 * Builds src/service-worker.ts into build/service-worker.js after the page bundle.
 *
 * A second entry of the page build would share chunks with it, and a worker that imports chunks
 * has to be registered as a module worker, which the browser floor (Firefox 104) does not load.
 * So the worker is its own single-file classic script, next to index.html, where
 * service-worker-registration.ts registers it from.
 */
export function serviceWorkerBuild(define: Record<string, string>): Plugin {
    let root = ''
    let outDir = ''
    let target: string | string[] | false | undefined
    let mode = 'production'
    return {
        name: 'idea:service-worker-build',
        apply: 'build',
        configResolved(config) {
            root = config.root
            outDir = resolve(config.root, config.build.outDir)
            target = config.build.target as typeof target
            mode = config.mode
        },
        async closeBundle() {
            await build({
                root,
                mode,
                configFile: false,
                publicDir: false,
                logLevel: 'warn',
                define,
                build: {
                    outDir,
                    emptyOutDir: false,
                    sourcemap: false,
                    target,
                    copyPublicDir: false,
                    lib: {
                        entry: resolve(root, 'src/service-worker.ts'),
                        formats: ['iife'],
                        name: 'IdeaServiceWorker',
                        fileName: () => 'service-worker.js'
                    }
                }
            })
        }
    }
}
