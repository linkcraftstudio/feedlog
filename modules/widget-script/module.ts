import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, resolve } from 'node:path'
import { defineNuxtModule, useLogger } from '@nuxt/kit'

// Exposes the standalone browser runtime from `@feedlog/widget-runtime` as a
// static asset at the web root (`/widget.js`), so self-hosted deployments serve
// the script from their own origin without an external CDN dependency.

const WIDGET_RUNTIME_SPECIFIER = '@feedlog/widget-runtime/widget.js'

function resolveWidgetScriptFile(rootDir: string): string | null {
  const override = process.env.FEEDLOG_WIDGET_SCRIPT_FILE?.trim()
  if (override) {
    const resolved = resolve(rootDir, override)
    if (existsSync(resolved)) return resolved
  }

  const candidates = [
    createRequire(import.meta.url),
    createRequire(resolve(rootDir, 'package.json')),
  ]

  for (const req of candidates) {
    try {
      return req.resolve(WIDGET_RUNTIME_SPECIFIER)
    }
    catch {
      // Try next resolution root.
    }
  }

  return null
}

export default defineNuxtModule({
  meta: { name: 'widget-script' },
  setup(_options, nuxt) {
    const logger = useLogger('widget-script')

    nuxt.hook('nitro:config', (nitro) => {
      const filePath = resolveWidgetScriptFile(nuxt.options.rootDir)
      if (!filePath) {
        logger.warn(
          `Could not resolve "${WIDGET_RUNTIME_SPECIFIER}" (or FEEDLOG_WIDGET_SCRIPT_FILE); /widget.js will not be copied to public assets.`,
        )
        return
      }
      if (basename(filePath) !== 'widget.js') {
        logger.warn(`Expected widget.js filename, got "${filePath}"; skipping /widget.js public asset.`)
        return
      }

      const dir = dirname(filePath)
      nitro.publicAssets = nitro.publicAssets || []
      if (!nitro.publicAssets.some(asset => asset.dir === dir && asset.baseURL === '/')) {
        nitro.publicAssets.push({
          dir,
          baseURL: '/',
          fallthrough: true,
        })
      }
    })
  },
})
