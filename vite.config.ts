import path from 'path';
import { execSync } from 'child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { iconFontHref, scanIconNames } from './scripts/iconNames';

function resolveBuildId(): string {
  const fromEnv = process.env.FUTBOLPEDIA_BUILD_ID?.trim() || process.env.BUILD_ID?.trim();
  if (fromEnv) return fromEnv;
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  try {
    const sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
    if (sha) return `${stamp}-${sha}`;
  } catch {
    /* git unavailable in container builds */
  }
  return stamp;
}

export default defineConfig(() => {
    const buildId = resolveBuildId();
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
      },
      plugins: [
        react(),
        {
          // Asks Google Fonts for only the Material Symbols the source uses (about 30 KB instead of 1.1 MB).
          name: 'icon-font-subset',
          transformIndexHtml: (html: string) => html.replace('%ICON_FONT_HREF%', iconFontHref(scanIconNames(__dirname)).replace(/&/g, '&amp;')),
        },
      ],
      build: {
        rollupOptions: {
          output: {
            // Libraries change far less often than the app, so they cache across deploys.
            manualChunks: (id: string) => {
              if (!id.includes('node_modules')) return undefined;
              if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
              if (/node_modules\/(marked|dompurify)\//.test(id)) return 'markdown';
              return 'vendor';
            },
          },
        },
      },
      define: {
        __FUTBOLPEDIA_BUILD_ID__: JSON.stringify(buildId),
      },
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
