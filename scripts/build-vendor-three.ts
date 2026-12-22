import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const webDir = resolve(import.meta.dir, "../web");
const outDir = resolve(webDir, "dist/static/vendor/three");
await mkdir(outDir, { recursive: true });

const coreBuild = await Bun.build({
  entrypoints: [resolve(webDir, "src/vendor-three-core.ts")],
  outdir: outDir,
  naming: "three.module.js",
  target: "browser",
  format: "esm",
  minify: true,
});
if (!coreBuild.success) {
  console.error(coreBuild.logs);
  process.exit(1);
}

const addonsBuild = await Bun.build({
  entrypoints: [resolve(webDir, "src/vendor-three-addons.ts")],
  outdir: outDir,
  naming: "addons.js",
  target: "browser",
  format: "esm",
  minify: true,
  plugins: [
    {
      name: "external-three-core",
      setup(build) {
        build.onResolve({ filter: /^three$/ }, () => ({
          path: "./three.module.js",
          external: true,
        }));
      },
    },
  ],
});
if (!addonsBuild.success) {
  console.error(addonsBuild.logs);
  process.exit(1);
}
