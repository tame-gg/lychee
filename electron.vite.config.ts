import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { version } from './package.json'
import { netdVersion } from './scripts/netd-version.mjs'

export default defineConfig({
  main: {
    define: {
      // The network helper version this Lychee runs: the hash of the helper's source that
      // scripts/build-netd.mjs stamps into the helper built from the same tree.
      __NETD_VERSION__: JSON.stringify(netdVersion())
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    define: {
      __APP_VERSION__: JSON.stringify(version)
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), tailwindcss()]
  }
})
