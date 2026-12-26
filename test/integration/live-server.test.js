const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  LiveLspClient,
  fileUri,
  position,
  positionParams,
} = require("../../spec/helpers/live-lsp-client");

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

describe("ide-yaml bundled server", () => {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      await lumine.packages.activatePackage("ide-yaml");
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-yaml-live-"));
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      fs.rmSync(rootPath, { recursive: true, force: true });
      await lumine.packages.deactivatePackage("ide-yaml");
    },
    { timeout: 20000 },
  );

  it(
    "exercises every advertised feature and the document lifecycle",
    { timeout: 20000 },
    async () => {
      const schemaPath = path.join(rootPath, "schema.json");
      const filePath = path.join(rootPath, "fixture.yaml");
      const uri = fileUri(filePath);
      // Schema matching uses both the original URI and the normalized URI.
      // Match their exact paths so globstar does not skip hidden ancestors.
      const pathname = new URL(uri).pathname;
      const normalizedPathname = decodeURIComponent(pathname)
        .replace(/^\/[A-Z]:/, (drive) => drive.toLowerCase())
        .replace(/[?#]/g, (delimiter) => encodeURIComponent(delimiter));
      const filePatterns = [pathname, normalizedPathname].map((pattern) =>
        pattern.replace(/[\\*?{}()[\]!+@|]/g, "\\$&"),
      );
      fs.writeFileSync(
        schemaPath,
        JSON.stringify({
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", description: "A human-readable name." },
            enabled: { type: "boolean", description: "Whether this entry is enabled." },
            anchor: { type: "string" },
            copy: { type: "string" },
            items: { type: "array", items: { type: "string" } },
            parent: { type: "object" },
            group: { type: "object" },
            $ref: { type: "string" },
          },
          additionalProperties: false,
        }),
      );
      lumine.config.set("ide-yaml.yaml.schemas", {
        [fileUri(schemaPath)]: filePatterns,
      });
      lumine.config.set("ide-yaml.yaml.schemaStore.enable", false);
      lumine.config.set("ide-yaml.yaml.kubernetesCRDStore.enable", false);

      const source = [
        "name:      42",
        "anchor: &shared hello",
        "copy: *shared",
        "items: [one,two]",
        "parent:",
        "",
        "group:",
        "  child: value",
        '$ref: "#/name"',
        "",
      ].join("\n");
      fs.writeFileSync(filePath, source);
      const { capabilities } = await client.start();
      assert.equal(client.launch.cwd, rootPath);
      client.open(uri, "yaml", source);

      assert.notEqual(capabilities.completionProvider, undefined);
      assert.equal(capabilities.hoverProvider, true);
      assert.equal(capabilities.definitionProvider, true);
      assert.equal(capabilities.documentSymbolProvider, true);
      assert.notEqual(capabilities.documentOnTypeFormattingProvider, undefined);
      assert.equal(capabilities.renameProvider.prepareProvider, true);
      assert.equal(capabilities.codeActionProvider, true);
      assert.notEqual(capabilities.codeLensProvider, undefined);
      assert.notEqual(capabilities.documentLinkProvider, undefined);
      assert.equal(capabilities.foldingRangeProvider, true);
      assert.equal(capabilities.selectionRangeProvider, true);
      assert.ok(capabilities.executeCommandProvider.commands.includes("jumpToSchema"));

      const formatterRegistration = await client.waitFor(
        () => client.registrations.find(({ method }) => method === "textDocument/formatting"),
        "dynamic formatter registration",
      );
      assert.equal(formatterRegistration.registerOptions.documentSelector[0].language, "yaml");

      const published = await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(({ params }) => params.diagnostics.length > 0),
        "schema diagnostics",
      );
      const typeDiagnostic = published.params.diagnostics.find(({ code }) => code === 0);
      assert.ok(typeDiagnostic.message.includes('Expected "string"'));

      const completion = await client.request("textDocument/completion", positionParams(uri, 0, 0));
      assert.equal(
        completion.items.some(({ label }) => label === "enabled"),
        true,
      );

      const hover = await client.request("textDocument/hover", positionParams(uri, 0, 1));
      assert.ok(hover.contents.value.includes("A human-readable name."));

      const definition = await client.request("textDocument/definition", positionParams(uri, 2, 8));
      assert.equal(definition[0].targetSelectionRange.start.line, 1);

      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(symbols.map(({ name }) => name).includes("items"));
      assert.equal(symbols.find(({ name }) => name === "items").children.length, 2);

      const links = await client.request("textDocument/documentLink", {
        textDocument: { uri },
      });
      assert.ok(links[0].target.includes("#1,"));

      const folding = await client.request("textDocument/foldingRange", {
        textDocument: { uri },
      });
      assert.ok(folding.length > 0);

      const selection = await client.request("textDocument/selectionRange", {
        textDocument: { uri },
        positions: [position(3, 10)],
      });
      assert.notEqual(selection[0].parent, undefined);

      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.ok(edits[0].newText.includes("name: 42"));
      assert.ok(edits[0].newText.includes("items: [one, two]"));

      const onTypeEdits = await client.request("textDocument/onTypeFormatting", {
        ...positionParams(uri, 5, 0),
        ch: "\n",
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.equal(onTypeEdits[0].newText, "  ");

      const prepared = await client.request(
        "textDocument/prepareRename",
        positionParams(uri, 1, 10),
      );
      assert.equal(prepared.start.character, 9);
      const rename = await client.request("textDocument/rename", {
        ...positionParams(uri, 1, 10),
        newName: "renamed",
      });
      assert.deepEqual(
        rename.changes[uri].map(({ newText }) => newText),
        ["renamed", "renamed"],
      );

      const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: typeDiagnostic.range,
        context: { diagnostics: [typeDiagnostic] },
      });
      assert.equal(actions[0].command.command, "jumpToSchema");
      assert.equal(
        await client.request("workspace/executeCommand", {
          command: actions[0].command.command,
          arguments: actions[0].command.arguments,
        }),
        null,
      );

      const lenses = await client.request("textDocument/codeLens", {
        textDocument: { uri },
      });
      assert.equal(lenses[0].command.command, "jumpToSchema");

      const beforeChange = client.messages("textDocument/publishDiagnostics").length;
      const fixed = source
        .replace("name:      42", 'name: "demo"')
        .replace("parent:\n", "parent: {}\n");
      client.change(uri, fixed);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .slice(beforeChange)
            .find(({ params }) => params.diagnostics.length === 0),
        "cleared diagnostics after didChange",
      );

      const beforeClose = client.messages("textDocument/publishDiagnostics").length;
      client.closeDocument(uri);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .slice(beforeClose)
            .find(({ params }) => params.diagnostics.length === 0),
        "cleared diagnostics after didClose",
      );
    },
  );
});
