import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { pathExists } from './utils.js';

function resolveLocalAsset(outputDirectory, entryDirectory, assetUrl) {
  const cleanUrl = String(assetUrl).split(/[?#]/u)[0];
  if (cleanUrl === ''
    || cleanUrl.startsWith('#')
    || cleanUrl.startsWith('//')
    || /^[a-z][a-z\d+.-]*:/iu.test(cleanUrl)) {
    return null;
  }
  const decoded = decodeURIComponent(cleanUrl);
  const candidate = decoded.startsWith('/')
    ? path.resolve(outputDirectory, decoded.slice(1))
    : path.resolve(entryDirectory, decoded);
  const relative = path.relative(outputDirectory, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return candidate;
}

async function bundleLocalModule(scriptPath, workingDirectory) {
  const source = await readFile(scriptPath, 'utf8');
  const hasImports = /(?:\bimport\s*(?:\(|[\s\S]*?\bfrom\s*)|\bexport\s+[\s\S]*?\bfrom\s*)["'][^"']+["']/u.test(source);
  if (!hasImports) return { code: source, module: true };

  try {
    const requireFromProject = createRequire(path.join(workingDirectory, 'package.json'));
    const rollupEntry = requireFromProject.resolve('rollup');
    const { rollup } = await import(pathToFileURL(rollupEntry).href);
    const bundle = await rollup({ input: scriptPath });
    try {
      const generated = await bundle.generate({
        format: 'iife',
        inlineDynamicImports: true,
        name: 'LabelJobOfflineBundle',
      });
      const chunk = generated.output.find((item) => item.type === 'chunk');
      if (!chunk) throw new Error('Rollup 没有生成 JavaScript 代码块');
      return { code: chunk.code, module: false };
    } finally {
      await bundle.close();
    }
  } catch (error) {
    throw new Error(`无法把 ES Module 合并为可双击运行的离线脚本：${error.message}`);
  }
}

export async function makeEntryOfflineRunnable(
  outputDirectory,
  entryFile,
  workingDirectory,
) {
  const entryPath = path.join(outputDirectory, entryFile);
  const entryDirectory = path.dirname(entryPath);
  let html = await readFile(entryPath, 'utf8');
  let inlinedScripts = 0;

  const scriptPattern = /<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/giu;
  const scripts = [...html.matchAll(scriptPattern)];
  for (const match of scripts) {
    const scriptPath = resolveLocalAsset(outputDirectory, entryDirectory, match[2]);
    if (!scriptPath || !await pathExists(scriptPath)) continue;
    const bundled = await bundleLocalModule(scriptPath, workingDirectory);
    const safeCode = bundled.code.replace(/<\/script/giu, '<\\/script');
    const type = bundled.module ? ' type="module"' : '';
    const inlineTag = `<script${type} data-label-job-inline="${path.basename(scriptPath)}">\n${safeCode}\n</script>`;
    html = html.replace(match[0], () => inlineTag);
    inlinedScripts += 1;
  }

  html = html.replace(/<link\b[^>]*>/giu, (tag) => {
    if (!/\brel\s*=\s*["']stylesheet["']/iu.test(tag)) return tag;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/iu)?.[1];
    const stylesheetPath = resolveLocalAsset(outputDirectory, entryDirectory, href);
    if (!stylesheetPath) return tag;
    return tag.replace(/\s+crossorigin(?:\s*=\s*(?:["'][^"']*["']|[^\s>]+))?/giu, '');
  });

  html = html.replace(
    /\b(src|href)=(['"])\/(?!\/)([^'"]+)\2/giu,
    (_match, attribute, quote, assetUrl) => `${attribute}=${quote}./${assetUrl}${quote}`,
  );
  await writeFile(entryPath, html, 'utf8');
  return { entryPath, inlinedStyles: 0, inlinedScripts };
}
