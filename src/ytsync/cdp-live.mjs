import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expr } from './studio-dom.mjs';

export async function makeLiveCdp(drv, config, pluginModule = new URL('../plugin.mjs', import.meta.url)) {
  if (drv.mode !== 'direct') throw new Error('ytsync 上传与提交需要 driver: direct');
  const dir = existsSync(pluginModule) ? (await import(pluginModule.href)).pluginDir() : config.pluginDir;
  if (!dir) throw new Error('请设置 config.json 的 pluginDir');
  return {
    evaluate: drv.evaluate,
    click: drv.click,
    sleep: drv.sleep,
    screenshot: drv.screenshot,
    async setFiles(tab, expression, files) {
      // driver.ensure() 已经初始化插件需要的 chrome shim。
      const { setFiles } = await import(pathToFileURL(path.resolve(dir, 'lib/cdp.js')).href);
      await setFiles(tab, expression, files);
    },
  };
}

export async function probeStudio(drv, archive) {
  await drv.ensure();
  await fs.mkdir(archive, { recursive: true });
  const pages = [];
  for (const [name, url] of [
    ['studio', 'https://studio.youtube.com/'],
    ['upload', 'https://www.youtube.com/upload'],
  ]) {
    pages.push(await drv.withTab(url, async (tab) => {
      const page = await drv.evaluate(tab, expr.probe());
      const screenshot = path.join(archive, `${name}.jpg`);
      await fs.writeFile(screenshot, await drv.screenshot(tab));
      return { name, ...page, screenshot };
    }));
  }
  return pages;
}
