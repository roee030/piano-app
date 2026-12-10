import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { tutorPlugin } from './server/tutor';
import { youtubePlugin } from './server/youtube';

// Web MIDI needs a secure context. localhost counts as secure; for another
// machine on the LAN, run `npm run dev:https` (a self-signed certificate).
export default defineConfig(({ mode }) => ({
  // GitHub Pages serves the app from /<repo>/, set by the deploy workflow
  base: process.env.PAGES_BASE ?? '/',
  plugins: [react(), tutorPlugin(), youtubePlugin(), ...(mode === 'https' ? [basicSsl()] : [])],
  // The Python environment has tens of thousands of files to watch
  server: { port: 5173, watch: { ignored: ['**/scripts/.venv/**'] } },
  // VexFlow bundles its music fonts (~1 MB), so a single large chunk is expected
  build: { chunkSizeWarningLimit: 1600 },
  // Found at startup rather than when the transcription worker first runs,
  // which would reload the page mid-conversion in dev
  optimizeDeps: { include: ['@tensorflow/tfjs', '@spotify/basic-pitch', '@spotify/basic-pitch/esm/toMidi'] },
  worker: { format: 'es' },
  test: {
    // Published as ES modules without file extensions, which Node can't import itself
    server: { deps: { inline: [/basic-pitch/] } },
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
}));
