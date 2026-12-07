import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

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

// 離線玩：打包時產生 sw.js。快取名稱帶「程式＋資料」的雜湊，換版就整個換掉，
// 不會拿舊的道路檔配新的題庫索引（路的 id 每版可能不同）
const serviceWorker = (): Plugin => ({
  name: 'service-worker',
  apply: 'build',
  generateBundle(_opts, bundle) {
    const hash = createHash('sha1');
    const walk = (dir: string) => {
      for (const f of readdirSync(dir).sort()) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else hash.update(f).update(readFileSync(p));
      }
    };
    walk(path.resolve('public/data'));
    const files = Object.keys(bundle).sort();
    hash.update(files.join('\n'));
    // 開站一定要的：頁面、程式、樣式、題庫索引、區界。字型和各區道路等用到才快取
    const shell = ['./', ...files.filter((f) => /\.(m?js|css)$/.test(f)).map((f) => './' + f),
      './data/roads-index.json', './data/districts.topo.json', './data/areas.json'];
    const tpl = readFileSync(path.resolve('src/sw-template.js'), 'utf8');
    this.emitFile({
      type: 'asset', fileName: 'sw.js',
      source: tpl.replace('__CACHE__', 'trq-' + hash.digest('hex').slice(0, 12)).replace('__SHELL__', JSON.stringify(shell)),
    });
  },
});

// base: './' 讓打包結果放在任何網址底下都能用（GitHub Pages 的 /<repo>/ 子路徑也可以）
export default defineConfig({
  base: './',
  plugins: [woff2Only(), serviceWorker()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
  server: { host: true },
});
