import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react-swc'
import tailwindcss from '@tailwindcss/vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version: string }

/**
 * Chunk size budget (AUT-418): the build fails when the first download (the entry chunk) or any single chunk grows
 * past its limit, so a change that pulls a whole module back into the first download is caught in CI.
 */
const ENTRY_BUDGET_KB = 600
const CHUNK_BUDGET_KB = 1200
function chunkBudget(): Plugin {
  return {
    name: 'chunk-budget',
    apply: 'build',
    generateBundle(_options, bundle) {
      const over: string[] = []
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk') continue
        const kb = Buffer.byteLength(file.code) / 1024
        const limit = file.isEntry ? ENTRY_BUDGET_KB : CHUNK_BUDGET_KB
        if (kb > limit) over.push(`${file.fileName} is ${Math.round(kb)} kB, over the ${limit} kB ${file.isEntry ? 'entry' : 'chunk'} budget`)
      }
      if (over.length) this.error(`Chunk size budget exceeded (AUT-418):\n${over.join('\n')}\nLoad the screen or component that grew with lazyPage or lazyNamed (src/lib/lazyPage.ts).`)
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [react(), tailwindcss(), chunkBudget()],
  build: {
    // Vite's own warning matches the chunk budget above.
    chunkSizeWarningLimit: CHUNK_BUDGET_KB,
    rollupOptions: {
      output: {
        // React and the router change rarely, so they get their own chunk that browsers keep between releases.
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom)[\\/]/.test(id)) return 'vendor-react'
          return undefined
        },
      },
    },
  },
  resolve: {
    alias: {
      // Canonical permission constants live in server/src/shared (TaskFlow spec).
      '@shared': path.resolve(__dirname, '../server/src/shared'),
    },
  },
  server: {
    headers: {
      // Allow PA Control Center to embed Atrium
      'Content-Security-Policy':
        "frame-ancestors 'self' http://localhost:5174 http://127.0.0.1:5174",
    },
    proxy: {
      '/api': {
        target: 'http://localhost:5001',
        changeOrigin: true,
      },
    },
  },
})
