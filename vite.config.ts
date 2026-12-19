import { readFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string
}

const apiProxy = {
  '/api': {
    target: 'http://127.0.0.1:8787',
    changeOrigin: true,
  },
}

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    // Bind to loopback by default. Exposing the dev server to the LAN requires
    // an explicit opt-in via VITE_DEV_HOST=0.0.0.0 (or a specific address).
    host: process.env.VITE_DEV_HOST || '127.0.0.1',
    proxy: apiProxy,
  },
  preview: {
    port: 4173,
    host: '127.0.0.1',
    proxy: apiProxy,
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('@iconify')) return 'icons'
          if (id.includes('@radix-ui') || id.includes('lucide-react')) return 'ui'
          if (id.includes('zod')) return 'validation'
          // React/router/small libraries stay in the default entry chunk; manual
          // react/vendor splits create a Rollup circular chunk via commonjsHelpers.
          return undefined
        },
      },
      onwarn(warning, warn) {
        // zod v4 ships @__PURE__ comments that Rollup cannot interpret. They
        // are harmless and only add noise to deployment logs.
        if (
          warning.code === 'INVALID_ANNOTATION' &&
          warning.id &&
          /node_modules[\\/]zod[\\/]/.test(warning.id)
        ) {
          return
        }
        warn(warning)
      },
    },
  },
})
