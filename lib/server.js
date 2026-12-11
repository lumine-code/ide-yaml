const serverModule = "yaml-language-server/bin/yaml-language-server";

exports.managedServer = {
  source: "npm",
  displayName: "YAML Language Server",
  packages: ["yaml-language-server"],
  module: `node_modules/${serverModule}`,
  bundled: true,
};

exports.stdioServer = {
  configuredPathKey: "ide-yaml.serverPath",
  bundledModule: () => require.resolve(serverModule),
  args: ["--stdio"],
  allowShellWrapper: true,
};
