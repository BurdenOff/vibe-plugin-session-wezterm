import { knipConfig } from "@burdenoff/toolchain/knip/base";

export default knipConfig({
  entry: ["src/index.ts", "src/attach.ts", "src/console-wrap.ts"],
  project: ["src/**/*.ts"],
  // Served to the browser by src/pane-server.ts, which reads the files
  // through require.resolve at run time (never imported as modules).
  ignoreDependencies: [
    "@xterm/xterm",
    "@xterm/addon-fit",
    "@xterm/addon-web-links",
  ],
});
