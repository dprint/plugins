import { renderHomeHtml } from "./homeView.jsx";
import { type PluginsData, readInfoFile } from "./readInfoFile.js";

// caches the rendered HTML per cached PluginsData reference so repeated
// requests do not re-run SSR until info.json rebuilds
const renderedHtmlCache = new WeakMap<Readonly<PluginsData>, string>();

export async function renderHome(origin: string, ctx?: ExecutionContext) {
  const pluginsData = await readInfoFile(origin, ctx);
  let html = renderedHtmlCache.get(pluginsData);
  if (html == null) {
    html = renderHomeHtml(pluginsData);
    renderedHtmlCache.set(pluginsData, html);
  }
  return html;
}
