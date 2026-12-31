import type {
  ActionName,
  BaseParams,
  Context,
  DppOptions,
  ExtName,
  ExtOptions,
  Plugin,
  ProtocolName,
} from "./types.ts";
import type { Loader } from "./loader.ts";
import type { ConfigReturn } from "./base/config.ts";
import type { BaseExt } from "./base/ext.ts";
import type { Protocol } from "./base/protocol.ts";
import type { Dpp } from "./base/dpp.ts";
import { extAction, getExt, getProtocols } from "./ext.ts";
import {
  convert2List,
  hasHelpFiles,
  isDirectory,
  linkPath,
  mergeFtplugins,
  parseHooksFile,
  printError,
  readHooksFile,
  safeStat,
  sameJson,
} from "./utils.ts";

import type { Denops } from "@denops/std";
import * as fn from "@denops/std/function";
import * as vars from "@denops/std/variable";

import { existsSync } from "@std/fs/exists";
import { dirname } from "@std/path/dirname";
import { extname } from "@std/path/extname";
import { join } from "@std/path/join";
import { assertEquals } from "@std/assert/equals";
import { is } from "@core/unknownutil/is";
import { isAbsolute } from "@std/path/is-absolute";

export class DppImpl implements Dpp {
  #loader: Loader;

  constructor(loader: Loader) {
    this.#loader = loader;
  }

  extAction(
    denops: Denops,
    context: Context,
    options: DppOptions,
    extName: ExtName,
    actionName: ActionName,
    actionParams: BaseParams = {},
  ): Promise<unknown | undefined> {
    return extAction(
      denops,
      this.#loader,
      context,
      options,
      extName,
      actionName,
      actionParams,
    );
  }

  getExt(
    denops: Denops,
    options: DppOptions,
    extName: ExtName,
  ): Promise<
    [
      BaseExt<BaseParams> | undefined,
      ExtOptions,
      BaseParams,
    ]
  > {
    return getExt(
      denops,
      this.#loader,
      options,
      extName,
    );
  }

  getProtocols(
    denops: Denops,
    options: DppOptions,
  ): Promise<Record<ProtocolName, Protocol>> {
    return getProtocols(denops, this.#loader, options);
  }

  async makeState(
    denops: Denops,
    options: DppOptions,
    basePath: string,
    configPath: string,
    name: string,
    configReturn: ConfigReturn,
    extraArgs: Record<string, unknown>,
  ) {
    const hasWindows = await fn.has(denops, "win32");
    const hasLua = denops.meta.host === "nvim" || await fn.has(denops, "lua");

    let multipleHooks = configReturn.multipleHooks ?? [];

    // Check plugin-option-if is enabled
    const checkIf = (plugin: Plugin) => {
      if (!("if" in plugin)) {
        return true;
      }

      if (is.Boolean(plugin.if)) {
        return plugin.if;
      }

      // Eval plugin-option-if string.
      return denops.call("eval", plugin.if) as Promise<boolean>;
    };

    // Initialize plugins
    const protocols = await getProtocols(denops, this.#loader, options);
    const recordPlugins: Record<string, Plugin> = {};
    const availablePlugins: Record<string, Plugin> = {};
    for (let basePlugin of configReturn.plugins) {
      // NOTE: detectPlugin changes "plugin" value
      await detectPlugin(
        denops,
        options,
        protocols,
        basePlugin,
      );

      if (configReturn.groups && basePlugin.group) {
        for (const group of convert2List(basePlugin.group)) {
          if (!configReturn.groups[group]) {
            await printError(
              denops,
              `Not available group: "${group}" in ${basePlugin.name}`,
            );

            continue;
          }

          basePlugin = {
            ...configReturn.groups[group],
            ...basePlugin,
          };
        }
      }

      if (basePlugin.hooks_file) {
        for (const hooksFile of convert2List(basePlugin.hooks_file)) {
          basePlugin = {
            ...basePlugin,
            ...parseHooksFile(
              options.hooksFileMarker,
              await readHooksFile(denops, hooksFile),
              hooksFile,
            ),
          };
        }
      }

      if (!basePlugin.path) {
        await printError(
          denops,
          `"path" must be set: "${basePlugin.name}"`,
        );
      }

      const plugin = initPlugin(
        basePlugin,
        basePath,
        hasLua,
      );
      if (!plugin) {
        continue;
      }

      if (recordPlugins[plugin.name]) {
        await printError(
          denops,
          `Duplicated plugin is detected: "${plugin.name}"`,
        );
      }

      recordPlugins[plugin.name] = plugin;

      if (
        await isDirectory(plugin.path) &&
        await checkIf(plugin)
      ) {
        availablePlugins[plugin.name] = plugin;
      }
    }

    const dppRuntimepath = `${basePath}/${name}/.dpp`;
    if (await isDirectory(dppRuntimepath)) {
      // Remove old runtime files
      for await (const entry of Deno.readDir(dppRuntimepath)) {
        if (entry.name !== "doc") {
          await Deno.remove(join(dppRuntimepath, entry.name), {
            recursive: true,
          });
        }
      }
    } else {
      await Deno.mkdir(dppRuntimepath, { recursive: true });
    }

    // Get runtimepath
    // NOTE: Use init_runtimepath.
    // Because "makeState" may be called after VimEnter.
    const currentRuntimepath = await vars.g.get(
      denops,
      "dpp._init_runtimepath",
    );

    const rtps = await denops.call(
      "dpp#util#_split_rtp",
      currentRuntimepath,
    ) as string[];

    const runtimeIndex = rtps.indexOf(
      await denops.call("dpp#util#_get_runtime_path") as string,
    );
    if (runtimeIndex < 0) {
      throw new Error("Vim runtime path is not found in runtimepath.");
    }

    const runtimePath = await denops.call(
      "dpp#util#_get_runtime_path",
    ) as string;
    const addRtp = async (plugin: Plugin) => {
      if (!plugin.rtp || plugin.rtp === "") {
        return;
      }

      if (!plugin.merged) {
        rtps.splice(runtimeIndex, 0, plugin.rtp);

        const afterDir = `${plugin.rtp}/after`;
        if (await isDirectory(afterDir)) {
          rtps.splice(rtps.indexOf(runtimePath) + 1, 0, afterDir);
        }
      }

      plugin.sourced = true;
    };

    // Add plugins runtimepath
    const depends = new Set<string>();
    const nonLazyPlugins = Object.values(availablePlugins)
      .filter((plugin) => plugin.rtp !== "" && !plugin.lazy)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    const hookSources = [];
    for (const plugin of nonLazyPlugins) {
      for (const depend of convert2List(plugin.depends)) {
        if (!availablePlugins[depend]) {
          await printError(
            denops,
            `Not available dependency: "${depend}" in ${plugin.name}`,
          );
          continue;
        } else {
          depends.add(depend);
        }
      }

      if (plugin.hook_source) {
        hookSources.push(plugin.hook_source);
      }

      await addRtp(plugin);
    }

    // Load dependencies
    for (const depend of depends) {
      const plugin = availablePlugins[depend];

      await addRtp(plugin);

      if (plugin.rtp !== "" && plugin.hook_source) {
        hookSources.push(plugin.hook_source);
      }
    }

    rtps.splice(rtps.indexOf(runtimePath), 0, dppRuntimepath);
    rtps.push(`${dppRuntimepath}/after`);

    const newRuntimepath = await denops.call(
      "dpp#util#_join_rtp",
      rtps,
      currentRuntimepath,
      dppRuntimepath,
    ) as string;

    function escapeVimSingleQuoted(value: string): string {
      return value.replaceAll("'", "''");
    }

    const stateVersion = await vars.g.get(denops, "dpp._state_version");
    let startupLines = [
      `if g:dpp._state_version !=# ${stateVersion}` +
      `| throw "State version error" | endif`,
      "let [" +
      "g:dpp.state.plugins," +
      "g:dpp.ftplugin," +
      "g:dpp.state.options," +
      "g:dpp.state.check_files," +
      "g:dpp.state.multiple_hooks," +
      "g:dpp.settings.extra_args" +
      "] = g:dpp.cache._state",
      `let g:dpp.settings.config_path = '${escapeVimSingleQuoted(configPath)}'`,
      `let &runtimepath = '${escapeVimSingleQuoted(newRuntimepath)}'`,
    ];

    if (!configReturn.ftplugins) {
      configReturn.ftplugins = {};
    }

    // hooksFiles
    if (configReturn.hooksFiles) {
      for (const hooksFile of configReturn.hooksFiles) {
        const parsedHooksFile = parseHooksFile(
          options.hooksFileMarker,
          await readHooksFile(denops, hooksFile),
          hooksFile,
        );

        // Use ftplugin only
        if (parsedHooksFile.ftplugin && is.Record(parsedHooksFile.ftplugin)) {
          mergeFtplugins(configReturn.ftplugins, parsedHooksFile.ftplugin);
        }
      }
    }

    let checkFiles = configReturn.checkFiles ?? [];
    checkFiles.push(configPath);
    if (configReturn.hooksFiles) {
      checkFiles = [...checkFiles, ...configReturn.hooksFiles];
    }

    if (await vars.g.get(denops, "dpp._did_load_filetypes", false)) {
      startupLines.push("filetype off");
    }
    if (await vars.g.get(denops, "dpp._did_load_ftplugin", false)) {
      startupLines.push("filetype plugin indent off");
    }
    if (configReturn.stateLines) {
      startupLines = [...startupLines, ...configReturn.stateLines];
    }

    // NOTE: inlineVimrcs must be before plugins hook_add.
    const inlineVimrcs = await Promise.all(options.inlineVimrcs.map(
      async (vimrc) => await denops.call("dpp#util#_expand", vimrc) as string,
    ));
    for await (const vimrc of inlineVimrcs) {
      const vimrcLines = (await Deno.readTextFile(vimrc)).split(/\r?\n/);
      if (extname(vimrc) == ".lua") {
        if (hasLua) {
          startupLines = [
            ...startupLines,
            "lua <<EOF",
            ...vimrcLines.filter((line) => !line.match(/^\s*$|^\s*--/)),
            "EOF",
          ];
        }
      } else {
        startupLines = [
          ...startupLines,
          ...vimrcLines.filter((line) => !line.match(/^\s*$|^\s*"/)),
        ];
      }

      checkFiles.push(vimrc);
    }

    for (const plugin of Object.values(availablePlugins)) {
      if (plugin.hooks_file) {
        for (const hooksFile of convert2List(plugin.hooks_file)) {
          checkFiles.push(hooksFile);
        }
      }

      if (plugin.hook_add) {
        startupLines.push(plugin.hook_add);
      }

      if (plugin.ftplugin) {
        mergeFtplugins(configReturn.ftplugins, plugin.ftplugin);
      }
    }

    // Check hook_add for multipleHooks
    const availablePluginNames = Object.values(availablePlugins).map((plugin) =>
      plugin.name
    );
    const nonLazyPluginNames = nonLazyPlugins.map((plugin) => plugin.name);
    multipleHooks = await Promise.all(multipleHooks.map(async (hooks) => {
      if (hooks.hooks_file) {
        hooks = {
          ...hooks,
          ...parseHooksFile(
            options.hooksFileMarker,
            await readHooksFile(denops, hooks.hooks_file),
            hooks.hooks_file,
          ),
        };
      }

      if (
        hooks.hook_add &&
        hooks.plugins.every((pluginName) =>
          availablePluginNames.includes(pluginName)
        )
      ) {
        startupLines.push(hooks.hook_add);
        hooks.hook_add = "";
      }

      if (
        hooks.hook_source &&
        hooks.plugins.every((pluginName) =>
          nonLazyPluginNames.includes(pluginName)
        )
      ) {
        hookSources.push(hooks.hook_source);
        hooks.hook_source = "";
      }

      return hooks;
    }));

    // Convert head backslashes
    for (const hooks of multipleHooks) {
      if (hooks.hook_add) {
        hooks.hook_add = hooks.hook_add.replaceAll(
          /\n\s*\\/g,
          "",
        );
      }
      if (hooks.hook_source) {
        hooks.hook_source = hooks.hook_source.replaceAll(
          /\n\s*\\/g,
          "",
        );
      }
      if (hooks.hook_post_source) {
        hooks.hook_post_source = hooks.hook_post_source.replaceAll(
          /\n\s*\\/g,
          "",
        );
      }
    }

    // Merge non lazy plugins hook_source
    startupLines = [...startupLines, ...hookSources];

    // Write startup script
    const startupFile = `${basePath}/${name}/startup.vim`;
    await Deno.writeTextFile(startupFile, startupLines.join("\n"));
    if (hasWindows) {
      await denops.call("dpp#util#_dos2unix", startupFile);
    }

    // Keep existing files only.
    const existingFiles: string[] = [];
    for (const path of checkFiles) {
      const expandedPath = await denops.call(
        "dpp#util#_expand",
        path,
      ) as string;

      if (await safeStat(expandedPath)) {
        existingFiles.push(path);
      }
    }
    // checkFiles must be unique
    checkFiles = [...new Set(existingFiles)];

    // Write state file
    const stateFile = `${basePath}/${name}/state.vim`;
    const stateLines = [
      JSON.stringify([
        recordPlugins,
        {},
        options,
        checkFiles,
        multipleHooks,
        extraArgs,
      ]),
    ];
    await Deno.writeTextFile(stateFile, stateLines.join("\n"));
    if (hasWindows) {
      await denops.call("dpp#util#_dos2unix", stateFile);
    }

    //console.log(startupLines);
    //console.log(stateLines);

    await this.#mergePlugins(
      denops,
      basePath,
      name,
      dppRuntimepath,
      options.skipMergeFilenamePattern,
      availablePlugins,
    );

    // Generate ftplugin files
    if (configReturn.ftplugins) {
      const generatedFtplugins = await denops.call(
        "dpp#util#_generate_ftplugin",
        dppRuntimepath,
        configReturn.ftplugins,
      ) as Record<string, string[]>;

      for (const path of Object.keys(generatedFtplugins)) {
        const parent = dirname(path);
        if (!await isDirectory(parent)) {
          await Deno.mkdir(parent, { recursive: true });
        }

        await Deno.writeTextFile(path, generatedFtplugins[path].join("\n"));
        if (hasWindows) {
          await denops.call("dpp#util#_dos2unix", path);
        }
      }
    }

    if (await fn.exists(denops, "#User#Dpp:makeStatePost")) {
      await denops.cmd("doautocmd <nomodeline> User Dpp:makeStatePost");
    }
  }

  async #mergePlugins(
    denops: Denops,
    basePath: string,
    name: string,
    dppRuntimepath: string,
    skipMergeFilenamePattern: string,
    recordPlugins: Record<string, Plugin>,
  ) {
    const hasWindows = await fn.has(denops, "win32");
    const ftdetectDir = `${dppRuntimepath}/ftdetect`;
    if (!await isDirectory(ftdetectDir)) {
      await Deno.mkdir(ftdetectDir, { recursive: true });
    }
    const docDir = `${dppRuntimepath}/doc`;
    if (!await isDirectory(docDir)) {
      await Deno.mkdir(docDir, { recursive: true });
    }

    const recordDocs = await getRecordDocs(
      skipMergeFilenamePattern,
      recordPlugins,
    );
    const mergeDocs = !sameJson(
      await loadRecordDocs(basePath, name),
      recordDocs,
    );
    if (mergeDocs) {
      // Remove old runtime files
      for await (const entry of Deno.readDir(docDir)) {
        await Deno.remove(join(docDir, entry.name), {
          recursive: true,
        });
      }
    }

    const srcs = mergeDocs ? ["doc", "ftdetect"] : ["ftdetect"];

    // Merge both ftdetect and help files
    for (const plugin of Object.values(recordPlugins)) {
      for (const src of srcs) {
        const srcDir = `${plugin.path}/${src}`;
        if (!plugin.path || !await isDirectory(srcDir)) {
          continue;
        }

        for await (const entry of Deno.readDir(srcDir)) {
          if (entry.name.match(skipMergeFilenamePattern)) {
            // Skip exists tag file to avoid overwrite
            continue;
          }

          await linkPath(
            hasWindows,
            join(srcDir, entry.name),
            join(src === "doc" ? docDir : ftdetectDir, entry.name),
          );
        }
      }
    }

    if (mergeDocs) {
      // Execute :helptags when docDir contains help files
      if (await hasHelpFiles(docDir)) {
        try {
          await denops.cmd(`silent helptags ${docDir}`);
        } catch (e: unknown) {
          await printError(
            denops,
            e,
            `:helptags failed`,
          );
        }
      }

      const tagsPath = `${dppRuntimepath}/doc/tags`;
      let tagLines: string[] = [];
      if (await safeStat(tagsPath)) {
        const content = await Deno.readTextFile(`${dppRuntimepath}/doc/tags`);
        tagLines = content.split("\n").filter(Boolean);
      }

      // NOTE: taglines must be sorted.
      await Deno.writeTextFile(
        `${dppRuntimepath}/doc/tags`,
        Array.from(
          new Set(
            tagLines.concat(
              await generateTaglines(Object.values(recordPlugins)),
            ),
          ),
        ).sort().join("\n"),
      );

      await cacheDocFiles(
        denops,
        basePath,
        name,
        recordDocs,
      );
    }

    // Merge plugin files
    const defaultSkipFilenames = [
      ".git",
      "deno.json",
      "deno.jsonc",
      "doc",
      "ftdetect",
      "go.mod",
      "go.sum",
      "import_map.json",
      "import_map.jsonc",
    ];
    for (
      const plugin of Object.values(recordPlugins).filter((plugin) =>
        plugin.merged
      )
    ) {
      if (!plugin.path || !await isDirectory(plugin.path)) {
        continue;
      }

      for await (const entry of Deno.readDir(plugin.path)) {
        if (
          defaultSkipFilenames.indexOf(entry.name) >= 0 ||
          entry.name.match(skipMergeFilenamePattern)
        ) {
          // Skip
          continue;
        }

        await linkPath(
          hasWindows,
          join(plugin.path, entry.name),
          join(dppRuntimepath, entry.name),
        );
      }
    }
  }
}

function initPlugin(plugin: Plugin, basePath: string, hasLua: boolean): Plugin {
  if (!plugin.path) {
    return plugin;
  }

  plugin.sourced = false;

  if (!isAbsolute(plugin.path)) {
    // "path" must be absolute path.
    plugin.path = `${basePath}/${plugin.path}`;
  }

  if (plugin.rev && plugin.rev.length > 0) {
    // Add revision path
    plugin.path += `_${plugin.rev.replaceAll(/[^\w.-]/g, "_")}`;
  }

  if (plugin.script_type && plugin.script_type.length > 0) {
    // Add script_type path.
    plugin.path += `/${plugin.script_type}`;
  }

  // Set rtp
  // NOTE: !plugin.rtp === true if empty string
  if (plugin.rtp === undefined || plugin.rtp !== "") {
    plugin.rtp = !plugin.rtp ? plugin.path : `${plugin.path}/${plugin.rtp}`;
  }
  // Chomp
  plugin.rtp = plugin.rtp.replace(/\/$/, "");

  if (plugin.depends && is.String(plugin.depends)) {
    plugin.depends = [plugin.depends];
  }

  if (plugin.lazy === undefined) {
    // Default lazy set
    plugin.lazy = Object.keys(plugin).filter((key) =>
      key.startsWith("on_")
    ).length > 0;
  }

  if (plugin.merged === undefined) {
    // Default merged set
    plugin.merged = !plugin.lazy && [
          "local",
          "if",
          "hook_post_update",
        ].filter((key) => key in plugin).length <= 0 &&
      // A plugin may build its Go module where it is: it cannot be built in
      // the merged directory, which has no go.mod, and whose files are links,
      // which Go does not embed.
      !existsSync(join(plugin.path, "go.mod"));
  }

  // hooks
  const hooks: Record<string, string> = {};
  // Convert head backslashes
  for (
    const key of Object.keys(plugin).filter((key) => key.startsWith("hook_"))
  ) {
    hooks[key] = (plugin[key as keyof typeof plugin] as string).replaceAll(
      /\n\s*\\/g,
      "",
    );
  }

  // Convert lua_xxx keys
  if (hasLua) {
    for (
      const key of Object.keys(plugin).filter((key) => key.startsWith("lua_"))
    ) {
      const hook = key.replace(/^lua_/, "hook_");
      const lua = `lua <<EOF\n${plugin[key as keyof typeof plugin]}\nEOF\n`;
      if (hooks[hook]) {
        hooks[hook] += "\n" + lua;
      } else {
        hooks[hook] = lua;
      }
    }
  }

  Object.assign(plugin, hooks);

  return plugin;
}

async function detectPlugin(
  denops: Denops,
  options: DppOptions,
  protocols: Record<ProtocolName, Protocol>,
  plugin: Plugin,
) {
  // Detect protocol
  const detectProtocols = plugin.protocol
    ? protocols[plugin.protocol] ? [protocols[plugin.protocol]] : []
    : options.protocols.filter((protocolName) => protocols[protocolName]).map((
      protocolName,
    ) => protocols[protocolName]);

  if (plugin.protocol && detectProtocols.length === 0) {
    await printError(
      denops,
      `Not available protocol: "${plugin.protocol}" in ${plugin.name}`,
    );
    return;
  }

  for (const protocol of detectProtocols) {
    const detect = await protocol.protocol.detect({
      denops: denops,
      plugin,
      protocolOptions: protocol.options,
      protocolParams: protocol.params,
    });

    if (detect) {
      // Overwrite by detect()
      mergeDetectIntoPlugin(plugin, detect, protocol.protocol.name);

      break;
    }
  }
}

function mergeDetectIntoPlugin(
  plugin: Plugin,
  detect: Partial<Plugin>,
  protocolName: string,
): void {
  const p = plugin as Record<string, unknown>;
  const d = detect as Record<string, unknown>;

  for (const key of Object.keys(detect)) {
    if (!Object.prototype.hasOwnProperty.call(plugin, key)) {
      p[key] = d[key];
    }
  }

  p["protocol"] = protocolName;
  if (detect.name) {
    p["name"] = detect.name;
  }
}

type Tag = {
  title: string;
  pattern: string;
};

// Function to detect tags in a Markdown file
async function detectTagsInMarkdown(filePath: string): Promise<Tag[]> {
  const tags: Tag[] = [];
  const lines = await Deno.readTextFile(filePath).then((content) =>
    content.split("\n")
  );

  for (const line of lines) {
    // Match to markdown's (# title) or html's (<h1>title</h1>) pattern.
    const matches = line.match(
      /^\s*(#+\s*(.+)\s*$|<h[1-6][^>]*>\s*(.+)\s*<\/h[1-6]>)/,
    );

    if (!matches || matches.length <= 3) {
      continue;
    }

    // matches[2]: markdown subpattern
    // matches[3]: html subpattern
    const title = matches[2] !== undefined ? matches[2] : matches[3];
    const pattern = matches[1];

    tags.push({
      title: title.replace(/\s+/g, "-"),
      pattern: `/${
        pattern
          .replace(/\s+/g, "\\s\\+")
          .replace(/\//g, "\\/")
          .replace(/\./g, "\\.")
      }`,
    });
  }

  return tags;
}

async function generateTaglines(plugins: Plugin[]): Promise<string[]> {
  const taglines: string[] = [];

  const filteredPlugins = [];
  for (const plugin of plugins) {
    if (!(await isDirectory(`${plugin.rtp}/doc`))) {
      filteredPlugins.push(plugin);
    }
  }

  for (const plugin of filteredPlugins) {
    const markdownFiles = [];
    for (const file of ["README.md", "README.mkd"]) {
      const filePath = `${plugin.rtp}/${file}`;
      if (await safeStat(filePath)) {
        markdownFiles.push(filePath);
      }
    }

    for (const filePath of markdownFiles) {
      const tags = await detectTagsInMarkdown(filePath);

      for (const tag of tags) {
        const title = plugin.name.toLowerCase() === tag.title.toLowerCase()
          ? plugin.name
          : `${plugin.name}-${tag.title}`;
        taglines.push(`${title}\t${filePath}\t${tag.pattern}`);
      }
    }
  }

  return taglines;
}

async function cacheDocFiles(
  denops: Denops,
  basePath: string,
  name: string,
  recordDocs: Record<string, number>,
): Promise<void> {
  const hasWindows = await fn.has(denops, "win32");
  const docJson = `${basePath}/${name}/doc.json`;

  const docLines = [
    JSON.stringify(recordDocs),
  ];
  await Deno.writeTextFile(docJson, docLines.join("\n"));
  if (hasWindows) {
    await denops.call("dpp#util#_dos2unix", docJson);
  }
}

async function getRecordDocs(
  skipMergeFilenamePattern: string,
  recordPlugins: Record<string, Plugin>,
): Promise<Record<string, number>> {
  const recordDocs: Record<string, number> = {};

  for (const plugin of Object.values(recordPlugins)) {
    for (const file of ["README.md", "README.mkd"]) {
      const fullPath = `${plugin.rtp}/${file}`;
      const stat = await safeStat(fullPath);
      if (!stat) continue;

      recordDocs[fullPath] = stat.size;
    }

    for (const src of ["doc"]) {
      const srcDir = `${plugin.path}/${src}`;
      if (!plugin.path || !await isDirectory(srcDir)) {
        continue;
      }

      for await (const entry of Deno.readDir(srcDir)) {
        if (entry.name.match(skipMergeFilenamePattern)) {
          // Skip exists tag file to avoid overwrite
          continue;
        }

        const fullPath = join(srcDir, entry.name);

        const stat = await safeStat(fullPath);
        if (!stat) continue;

        recordDocs[fullPath] = stat.size;
      }
    }
  }

  return recordDocs;
}

async function loadRecordDocs(
  basePath: string,
  name: string,
): Promise<Record<string, number>> {
  const docJson = `${basePath}/${name}/doc.json`;
  if (!await safeStat(docJson)) {
    return {};
  }
  return JSON.parse(await Deno.readTextFile(docJson));
}

Deno.test("initPlugin", () => {
  assertEquals(
    initPlugin(
      {
        name: "foo",
        rev: "[hoge]",
        path: "repos/foo",
        script_type: "foo",
        rtp: "autoload",
      },
      "base",
      false,
    ),
    {
      name: "foo",
      path: "base/repos/foo__hoge_/foo",
      rtp: "base/repos/foo__hoge_/foo/autoload",
      rev: "[hoge]",
      script_type: "foo",
      lazy: false,
      merged: true,
      sourced: false,
    },
  );

  // lazy
  assertEquals(
    initPlugin(
      {
        name: "foo",
        path: "repos/foo",
        on_ft: "foo",
      },
      "base",
      false,
    ),
    {
      name: "foo",
      path: "base/repos/foo",
      rtp: "base/repos/foo",
      lazy: true,
      merged: false,
      on_ft: "foo",
      sourced: false,
    },
  );

  // hooks
  assertEquals(
    initPlugin(
      {
        name: "foo",
        path: "repos/foo",
        lua_add: "foo",
      },
      "base",
      true,
    ),
    {
      name: "foo",
      path: "base/repos/foo",
      rtp: "base/repos/foo",
      lazy: false,
      merged: true,
      sourced: false,
      hook_add: "lua <<EOF\nfoo\nEOF\n",
      lua_add: "foo",
    },
  );
});

Deno.test("initPlugin: a plugin with go.mod is not merged", () => {
  const dir = Deno.makeTempDirSync();
  try {
    Deno.writeTextFileSync(join(dir, "go.mod"), "module example.com/foo\n");
    assertEquals(
      initPlugin({ name: "foo", path: dir }, "base", false).merged,
      false,
    );
    // But when it is asked.
    assertEquals(
      initPlugin({ name: "foo", path: dir, merged: true }, "base", false)
        .merged,
      true,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
