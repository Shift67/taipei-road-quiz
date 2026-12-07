import { defineConfig, type Plugin } from 'vite';

// @fontsource 的 CSS 同時列了 woff2 和 woff；現在的瀏覽器都吃 woff2，
// 把 woff 的備援拿掉，打包結果就不會多出一倍的字型檔
const woff2Only = (): Plugin => ({
  name: 'woff2-only',
  enforce: 'pre',
  transform(code, id) {
    if (!id.includes('@fontsource') || !id.endsWith('.css')) return null;
    return code.replace(/,\s*url\([^)]+\.woff\)\s*format\(['"]woff['"]\)/g, '');
  },
});

// base: './' 讓打包結果放在任何網址底下都能用（GitHub Pages 的 /<repo>/ 子路徑也可以）
export default defineConfig({
  base: './',
  plugins: [woff2Only()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
  server: { host: true },
});
