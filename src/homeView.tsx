import { renderToString } from "preact-render-to-string";
import type { PluginData, PluginsData } from "./readInfoFile.js";

// renders the full home page document for the given plugins data. kept free of
// any server/data imports so it can be rendered in isolation (e.g. previews).
export function renderHomeHtml(pluginsData: PluginsData) {
  const content = renderToString(renderPage(pluginsData));
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="theme-color" content="#1e1e1e" />
    <meta name="description" content="Latest plugin versions for dprint, the pluggable and configurable code formatting platform." />
    <title>Plugins - dprint</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="/style.css" />
    <script>
      addEventListener("load", () => {
        let resetTimeout;
        for (const button of document.getElementsByClassName("copy-button")) {
          button.addEventListener("click", () => {
            const url = button.dataset.url;
            if (navigator.clipboard != null) {
              navigator.clipboard.writeText(url).catch(() => {});
            } else {
              // fallback for older browsers
              const textArea = document.createElement("textarea");
              textArea.value = url;
              document.body.appendChild(textArea);
              textArea.select();
              document.execCommand("copy");
              document.body.removeChild(textArea);
            }
            const original = button.textContent;
            button.textContent = "copied ✓";
            button.classList.add("copied");
            clearTimeout(resetTimeout);
            resetTimeout = setTimeout(() => {
              button.textContent = original;
              button.classList.remove("copied");
            }, 1600);
          });
        }

        // live filter
        const search = document.getElementById("plugin-search");
        if (search != null) {
          const rows = document.getElementsByClassName("plugin-row");
          const table = document.getElementsByClassName("plugin-table")[0];
          const noMatches = document.getElementById("no-matches");
          search.addEventListener("input", () => {
            const query = search.value.trim().toLowerCase();
            let visible = 0;
            for (const row of rows) {
              const match = query === "" || (row.dataset.search || "").indexOf(query) !== -1;
              row.hidden = !match;
              if (match) visible++;
            }
            if (table != null) table.hidden = visible === 0;
            if (noMatches != null) noMatches.hidden = visible !== 0;
          });
        }
      });
    </script>
  </head>
  <body>
    ${content}
  </body>
</html>
`;
}

function renderPage(pluginsData: PluginsData) {
  return (
    <main class="page">
      <div class="topbar">
        <input
          type="search"
          id="plugin-search"
          class="plugin-search"
          placeholder="Filter plugins…"
          aria-label="Filter plugins"
          autocomplete="off"
          spellcheck={false}
        />
        <a class="docs-link" href="https://dprint.dev/plugins">
          dprint plugin docs <span>↗</span>
        </a>
      </div>
      {renderPlugins(pluginsData)}
      <div id="no-matches" class="no-matches" hidden>No plugins match your filter.</div>
      {renderCommands()}
    </main>
  );
}

// builds the lowercased string the search filters against: name, url, npm
// specifier, version, description, config key, and every file extension / file
// name / exec command the plugin handles.
function pluginSearchText(plugin: PluginData) {
  const parts: (string | undefined)[] = [
    plugin.name,
    plugin.displayName,
    // the url stays searchable even when the npm specifier is what's shown
    plugin.url,
    latestReference(plugin),
    plugin.version,
    plugin.description,
    plugin.configKey,
    plugin.repoUrl,
    plugin.website,
    ...stringItems(plugin.keywords),
    ...stringItems(plugin.fileExtensions),
    ...stringItems(plugin.fileNames),
  ];
  if (Array.isArray(plugin.configItems)) {
    for (const item of plugin.configItems) {
      if (item == null || typeof item !== "object") {
        continue;
      }
      parts.push(...stringItems(item.match?.fileExtensions));
      if (Array.isArray(item.config?.commands)) {
        for (const command of item.config.commands) {
          if (command == null || typeof command !== "object") {
            continue;
          }
          if (typeof command.command === "string") {
            parts.push(command.command);
          }
          parts.push(...stringItems(command.exts));
        }
      }
    }
  }
  return parts.filter(Boolean).join(" ").toLowerCase();
}

function renderCommands() {
  const commands: { cmd: string; desc: string }[] = [
    { cmd: "dprint config update", desc: "Automatically updates the plugins in a config file." },
    { cmd: "dprint add", desc: "Adds one of these plugins via a multi-select prompt." },
    {
      cmd: "dprint add <plugin>",
      desc: "Adds a plugin by the name shown above (ex. dprint add typescript or dprint add g-plane/malva).",
    },
    { cmd: "dprint add <gh-org>/<gh-repo>", desc: "Adds any other plugin by GitHub repo." },
  ];
  return (
    <section class="commands">
      <h2>Helpful commands</h2>
      <ul>
        {commands.map((c) => (
          <li key={c.cmd}>
            <code>{c.cmd}</code> — {c.desc}
          </li>
        ))}
      </ul>
    </section>
  );
}

function renderPlugins(data: PluginsData) {
  return (
    <div class="plugin-table" role="table">
      <div class="plugin-table-head" role="row">
        <div role="columnheader">Plugin</div>
        <div role="columnheader">Latest URL</div>
        <div role="columnheader" class="num-col">Downloads (30d)</div>
        <div role="columnheader"></div>
      </div>
      {data.latest.map((plugin) => renderPlugin(plugin))}
    </div>
  );
}

function renderPlugin(plugin: PluginData) {
  return (
    <div class="plugin-row" role="row" key={plugin.name} data-search={pluginSearchText(plugin)}>
      <div class="col-name" role="cell">
        <span class="swatch"></span>
        <div class="name-block">
          <div class="name-line">
            <span class="name-text">{plugin.displayName ?? plugin.name}</span>
            {plugin.version ? <span class="version-tag">{plugin.version}</span> : null}
          </div>
          {renderPluginLinks(plugin)}
        </div>
      </div>
      <div class="col-url" role="cell">
        <code>{latestReference(plugin)}</code>
      </div>
      <div class="col-downloads num-col" role="cell">
        <span class="dl-label">Downloads (30d)</span>
        {plugin.downloadCount.allVersions?.toLocaleString("en-US")}
      </div>
      <div class="col-action" role="cell">
        <button
          type="button"
          class="copy-btn copy-button"
          title="Copy to clipboard"
          data-url={latestReference(plugin)}
        >
          copy
        </button>
      </div>
    </div>
  );
}

// what to put in a config file's `plugins` array: an npm specifier for a plugin
// published to npm, otherwise its plugins.dprint.dev url. both are kept in the
// data so this can become a user toggle later.
function latestReference(plugin: PluginData) {
  const npm = plugin.npm;
  if (npm?.version == null) {
    return plugin.url;
  }
  // mirrors how the cli writes an npm plugin into a config file: the path
  // within the package defaults by plugin kind, and is only spelled out when
  // it isn't the wasm default
  const isWasm = plugin.url.toLowerCase().endsWith(".wasm");
  const path = npm.path ?? (isWasm ? "plugin.wasm" : "plugin.json");
  return `npm:${npm.name}@${npm.version}${path === "plugin.wasm" ? "" : `/${path}`}`;
}

// the repo and docs links shown beneath a plugin's name. both are optional: the
// repo url is derived during the build and docs only exist for plugins with a
// dprint.dev page.
function renderPluginLinks(plugin: PluginData) {
  if (plugin.repoUrl == null && plugin.website == null) {
    return null;
  }
  return (
    <div class="plugin-links">
      {plugin.repoUrl
        ? (
          <a href={plugin.repoUrl} target="_blank" rel="noopener noreferrer">
            repo <span>↗</span>
          </a>
        )
        : null}
      {plugin.website
        ? (
          <a href={plugin.website} target="_blank" rel="noopener noreferrer">
            docs <span>↗</span>
          </a>
        )
        : null}
    </div>
  );
}

function stringItems(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
