const { resolveAdapterServer, serverContext } = require("./helpers/server-context");
const path = require("path");
const { pathToFileURL } = require("url");
const { managedServer, stdioServer } = require("../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(serverContext({ rootPath: __dirname, managedServer }), configuredPath);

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
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual(["--stdio"]);
    expect(launch.cwd).toBe(__dirname);
  });

  it("runs a configured JavaScript entry with Node", async () => {
    const configured = require.resolve("./helpers/server-context");
    const launch = await resolveServer(configured);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([configured, "--stdio"]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    expect(launch.command).toBe(process.execPath);
    const bundled = require.resolve("yaml-language-server/bin/yaml-language-server");
    expect(launch.args).toEqual([bundled, "--stdio"]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("./helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    expect(launch.args).toEqual([managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    expect(launch.version).toBe("9.9.9");
    expect((await resolveServer(process.execPath, managed)).command).toBe(process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    expect(managedServer.source).toBe("npm");
    expect(managedServer.bundled).toBe(true);
    expect(managedServer.module).toContain("node_modules/");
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
    expect(adapter.id).toBe("ide-yaml");
    expect(adapter.grammarScopes).toEqual(["source.yaml"]);
    expect(adapter.settingsKeyPaths).toEqual(["ide-yaml", "core.customFileTypes"]);
    expect(adapter.stdioServer.configuredPathKey).toBe("ide-yaml.serverPath");
    expect(adapter.stdioServer.allowShellWrapper).toBeTrue();
    expect(adapter.restartKeyPaths).toEqual(["core.customFileTypes"]);
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: __dirname }));
    expect(launch.cwd).toBe(__dirname);
    expect(launch.transport).toBe("stdio");
  });

  it("keeps server capabilities available for grammar-scoped feature overrides", () => {
    lumine.config.set("ide-yaml.features.diagnostics", false);
    lumine.config.set("ide-yaml.features.autocomplete", false);
    lumine.config.set("ide-yaml.features.hover", false);
    lumine.config.set("ide-yaml.features.format", false);

    const yaml = adapter.getWorkspaceConfiguration("yaml");
    expect(yaml.validate).toBe(true);
    expect(yaml.completion).toBe(true);
    expect(yaml.hover).toBe(true);
    expect(yaml.format.enable).toBe(true);
  });

  it("transcribes schema and formatter settings", () => {
    lumine.config.set("ide-yaml.yaml.schemas", {
      "schema.json": ["config/*.yaml"],
    });
    lumine.config.set("ide-yaml.yaml.customTags", ["!Ref scalar"]);
    lumine.config.set("ide-yaml.yaml.format.printWidth", 100);
    lumine.config.set("ide-yaml.yaml.flowSequence", "forbid");

    const yaml = adapter.getSettings().yaml;
    expect(yaml.schemas["schema.json"]).toEqual(["config/*.yaml"]);
    expect(yaml.customTags).toEqual(["!Ref scalar"]);
    expect(yaml.format.printWidth).toBe(100);
    expect(yaml.style.flowSequence).toBe("forbid");
  });

  it("answers the configuration sections the server pulls", async () => {
    await lumine.packages.activatePackage("language-yaml");
    lumine.config.set("editor.tabLength", 6);
    const filePath = path.join(__dirname, "fixture.yaml");
    const editor = await lumine.workspace.open(filePath);
    editor.setTabLength(3);
    editor.setSoftTabs(true);
    const uri = pathToFileURL(filePath).href;

    expect(adapter.getWorkspaceConfiguration("yaml", uri).yamlVersion).toBe("1.2");
    expect(adapter.getWorkspaceConfiguration("http", uri).proxyStrictSSL).toBe(false);
    expect(adapter.getWorkspaceConfiguration("[yaml]", uri)["editor.tabSize"]).toBe(3);
    expect(adapter.getWorkspaceConfiguration("editor", uri).detectIndentation).toBe(false);
    const lowerDriveUri = process.platform === "win32" ? uri.toLowerCase() : uri;
    expect(adapter.getWorkspaceConfiguration("[yaml]", lowerDriveUri)["editor.tabSize"]).toBe(3);
    lumine.config.set("core.customFileTypes", { "source.yaml": ["workflow", ".pipeline"] });
    const associations = adapter.getWorkspaceConfiguration("files", uri).associations;
    expect(associations["*.yaml"]).toBe("yaml");
    expect(associations["*.sls"]).toBe("yaml");
    expect(associations.Boxfile).toBe("yaml");
    expect(associations[".clang-format"]).toBe("yaml");
    expect(associations["*.sublime-syntax"]).toBe("yaml");
    expect(associations["*.workflow"]).toBe("yaml");
    expect(associations["*.pipeline"]).toBe("yaml");
    await lumine.packages.deactivatePackage("language-yaml");
  });

  it("resolves indentation from the first split only for formatting sections", async () => {
    const filePath = path.join(__dirname, "indexed.yaml");
    const editor = await lumine.workspace.open(filePath);
    const split = editor.copy();
    try {
      lumine.workspace.paneForItem(editor).splitRight({ items: [split] });
      editor.setTabLength(3);
      editor.setSoftTabs(false);
      split.setTabLength(7);
      split.setSoftTabs(true);
      const uri = pathToFileURL(filePath).href;
      const lookup = spyOn(lumine.workspace, "getTextEditorsForPath").and.callThrough();
      const allEditors = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
      for (const section of [undefined, "yaml", "http", "files", "other"])
        adapter.getWorkspaceConfiguration(section, uri);
      adapter.getWorkspaceConfiguration("editor", "file:///invalid%ZZ.yaml");
      expect(lookup).not.toHaveBeenCalled();

      expect(adapter.getWorkspaceConfiguration("[yaml]", uri)["editor.tabSize"]).toBe(3);
      expect(adapter.getWorkspaceConfiguration("editor", uri)).toEqual({
        detectIndentation: false,
        tabSize: 3,
        insertSpaces: false,
      });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(allEditors).not.toHaveBeenCalled();
    } finally {
      split.destroy();
      editor.destroy();
    }
  });

  it("offers switches for exactly the capabilities the server advertises", () => {
    const { configSchema } = require("../package.json");
    expect(Object.keys(configSchema.features.properties)).toEqual([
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
  const definitions = require("../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-yaml");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-yaml.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-yaml");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      expect(definitions[feature].type).toBe("boolean");
      expect(definitions[feature].default).toBe(true);
      const keyPath = `ide-yaml.features.${feature}`;
      expect(lumine.config.get(keyPath)).toBe(true);
      lumine.config.set(keyPath, false);
      expect(lumine.config.get(keyPath)).toBe(false);
    });
  }
});

describe("ide-yaml shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.version).toBeUndefined();
    expect(getManagedServer).not.toHaveBeenCalled();
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    await expectAsync(resolveServerWithContext(context, "")).toBeRejectedWithError(
      "The managed installation is corrupt.",
    );
    expect(getManagedServer).toHaveBeenCalledOnceWith();
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: jasmine.createSpy("select").and.resolveTo(null) };
    expect(await resolveServerWithContext({ rootPath: __dirname, resolver }, "")).toBeNull();
  });
});
