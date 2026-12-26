const { describe, afterEach, it, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolveAdapterServer, serverContext } = require("../../spec/helpers/server-context");
const path = require("path");
const { pathToFileURL } = require("url");
const { managedServer, stdioServer } = require("../../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
  );

const registerAdapter = () => {
  let adapter;
  const main = lumine.packages.getActivePackage("ide-yaml").mainModule;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

describe("ide-yaml server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("prefers the configured path", async () => {
    const launch = await resolveServer(process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--stdio"]);
    assert.equal(launch.cwd, specDirectory);
  });

  it("runs a configured JavaScript entry with Node", async () => {
    const configured = require.resolve("../../spec/helpers/server-context");
    const launch = await resolveServer(configured);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [configured, "--stdio"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    assert.equal(launch.command, process.execPath);
    const bundled = require.resolve("yaml-language-server/bin/yaml-language-server");
    assert.deepEqual(launch.args, [bundled, "--stdio"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("../../spec/helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    assert.deepEqual(launch.args, [managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    assert.equal(launch.version, "9.9.9");
    assert.equal((await resolveServer(process.execPath, managed)).command, process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    assert.equal(managedServer.source, "npm");
    assert.equal(managedServer.bundled, true);
    assert.ok(managedServer.module.includes("node_modules/"));
  });
});

describe("ide-yaml adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-yaml");
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-yaml");
  });

  it("registers with the language-server service", async () => {
    assert.equal(adapter.id, "ide-yaml");
    assert.deepEqual(adapter.grammarScopes, ["source.yaml"]);
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-yaml", "core.customFileTypes"]);
    assert.equal(adapter.stdioServer.configuredPathKey, "ide-yaml.serverPath");
    assert.equal(adapter.stdioServer.allowShellWrapper, true);
    assert.deepEqual(adapter.restartKeyPaths, ["core.customFileTypes"]);
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
  });

  it("keeps server capabilities available for grammar-scoped feature overrides", () => {
    lumine.config.set("ide-yaml.features.diagnostics", false);
    lumine.config.set("ide-yaml.features.autocomplete", false);
    lumine.config.set("ide-yaml.features.hover", false);
    lumine.config.set("ide-yaml.features.format", false);

    const yaml = adapter.getWorkspaceConfiguration("yaml");
    assert.equal(yaml.validate, true);
    assert.equal(yaml.completion, true);
    assert.equal(yaml.hover, true);
    assert.equal(yaml.format.enable, true);
  });

  it("transcribes schema and formatter settings", () => {
    lumine.config.set("ide-yaml.yaml.schemas", {
      "schema.json": ["config/*.yaml"],
    });
    lumine.config.set("ide-yaml.yaml.customTags", ["!Ref scalar"]);
    lumine.config.set("ide-yaml.yaml.format.printWidth", 100);
    lumine.config.set("ide-yaml.yaml.flowSequence", "forbid");

    const yaml = adapter.getSettings().yaml;
    assert.deepEqual(yaml.schemas["schema.json"], ["config/*.yaml"]);
    assert.deepEqual(yaml.customTags, ["!Ref scalar"]);
    assert.equal(yaml.format.printWidth, 100);
    assert.equal(yaml.style.flowSequence, "forbid");
  });

  it("answers the configuration sections the server pulls", async () => {
    await lumine.packages.activatePackage("language-yaml");
    lumine.config.set("editor.tabLength", 6);
    const filePath = path.join(specDirectory, "fixture.yaml");
    const editor = await lumine.workspace.open(filePath);
    editor.setTabLength(3);
    editor.setSoftTabs(true);
    const uri = pathToFileURL(filePath).href;

    assert.equal(adapter.getWorkspaceConfiguration("yaml", uri).yamlVersion, "1.2");
    assert.equal(adapter.getWorkspaceConfiguration("http", uri).proxyStrictSSL, false);
    assert.equal(adapter.getWorkspaceConfiguration("[yaml]", uri)["editor.tabSize"], 3);
    assert.equal(adapter.getWorkspaceConfiguration("editor", uri).detectIndentation, false);
    const lowerDriveUri = process.platform === "win32" ? uri.toLowerCase() : uri;
    assert.equal(adapter.getWorkspaceConfiguration("[yaml]", lowerDriveUri)["editor.tabSize"], 3);
    lumine.config.set("core.customFileTypes", { "source.yaml": ["workflow", ".pipeline"] });
    const associations = adapter.getWorkspaceConfiguration("files", uri).associations;
    assert.equal(associations["*.yaml"], "yaml");
    assert.equal(associations["*.sls"], "yaml");
    assert.equal(associations.Boxfile, "yaml");
    assert.equal(associations[".clang-format"], "yaml");
    assert.equal(associations["*.sublime-syntax"], "yaml");
    assert.equal(associations["*.workflow"], "yaml");
    assert.equal(associations["*.pipeline"], "yaml");
    await lumine.packages.deactivatePackage("language-yaml");
  });

  it("resolves indentation from the first split only for formatting sections", async (t) => {
    const filePath = path.join(specDirectory, "indexed.yaml");
    const editor = await lumine.workspace.open(filePath);
    const split = editor.copy();
    try {
      lumine.workspace.paneForItem(editor).splitRight({ items: [split] });
      editor.setTabLength(3);
      editor.setSoftTabs(false);
      split.setTabLength(7);
      split.setSoftTabs(true);
      const uri = pathToFileURL(filePath).href;
      const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
      const allEditors = t.mock.method(lumine.workspace, "getTextEditors");
      for (const section of [undefined, "yaml", "http", "files", "other"])
        adapter.getWorkspaceConfiguration(section, uri);
      adapter.getWorkspaceConfiguration("editor", "file:///invalid%ZZ.yaml");
      assert.equal(lookup.mock.callCount(), 0);

      assert.equal(adapter.getWorkspaceConfiguration("[yaml]", uri)["editor.tabSize"], 3);
      assert.deepEqual(adapter.getWorkspaceConfiguration("editor", uri), {
        detectIndentation: false,
        tabSize: 3,
        insertSpaces: false,
      });
      assert.equal(lookup.mock.callCount(), 2);
      assert.equal(allEditors.mock.callCount(), 0);
    } finally {
      split.destroy();
      editor.destroy();
    }
  });

  it("offers switches for exactly the capabilities the server advertises", () => {
    const { configSchema } = require("../../package.json");
    assert.deepEqual(Object.keys(configSchema.features.properties), [
      "diagnostics",
      "autocomplete",
      "hover",
      "definition",
      "symbols",
      "format",
      "rename",
      "codeActions",
      "codeLens",
    ]);
  });
});

describe("ide-yaml feature contracts", () => {
  const features = [
    "diagnostics",
    "autocomplete",
    "hover",
    "definition",
    "symbols",
    "format",
    "rename",
    "codeActions",
    "codeLens",
  ];
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-yaml");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-yaml.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-yaml");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-yaml.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-yaml shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    await assert.rejects(resolveServerWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(
      getManagedServer.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveServerWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
