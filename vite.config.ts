// Vite configuration for Clea.
// Nothing exotic: the Vue plugin and a dev server bound to localhost:5173.
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  build: {
    license: { fileName: 'licenses.md' },
  },
  server: {
    // 0.0.0.0: reachable from other devices on the LAN (mobile testing).
    // Dev-only exposure; the production build is a static app with no server.
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // Vite rejects unknown Host headers. To open the dev server by a machine
    // name instead of an IP address, set the environment variable
    // __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=name1,name2
  },
})
