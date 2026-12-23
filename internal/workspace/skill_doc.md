---
name: rexweb
description: Open and update HTML, Markdown (with Pele Mermaid diagrams and Pierre syntax highlighting), Pierre file trees, 3D STL and STEP/IGES CAD models, interactive Three.js visualisations, images, SVG, video, audio, PDF and directory viewer panes in the current rexweb session.
---
<!-- managed-by: rexweb -->

# rexweb Workspace, Viewer & Vendored Three.js Guide

Inside a `rexweb` terminal, environment variables identify your session, pane and baked-in browser libraries:

- `REX_SERVER`: Unix control socket (`unix:///...`) speaking `rex.control.v1`.
- `REX_SESSION`: Session ID (`session:<uuid>`) containing your pane.
- `REX_BLOCK`: Block ID (`block:<uuid>`) of your terminal pane.
- `REXWEB_THREE_MODULE`: `./_vendor/three/three.module.js` (`three@0.188.0`).
- `REXWEB_THREE_ADDONS`: `./_vendor/three/addons.js` (`OrbitControls`, `STLLoader`, `STLExporter`, `OBJLoader`, `GLTFLoader`, `PLYLoader`, `RoomEnvironment`).

## Open or update a viewer pane

Use `rexweb view` to display any browser-renderable workspace file (HTML with relative CSS/JS/images, `.step`/`.stp`/`.iges`/`.igs` B-Rep CAD models, binary or ASCII `.stl` 3D meshes, PNG/JPEG/WebP/GIF/AVIF, SVG, MP4/WebM/Ogg video and audio, PDF, plain text, or a directory) in a pane:

```sh
# Open a Pierre file browser at the current working directory (defaults to split left at 28%)
rexweb files

# Open a file browser at a specific directory, targeting a specific preview block, pre-expanded & filtered
rexweb files ./crates/api --target "$preview_block" --depth 1 --filter ".rs" --label "API files" --no-focus

# Split a viewer pane to the right of your terminal
rexweb view README.md
rexweb view report.html

# View a STEP/IGES CAD model or binary/ASCII 3D STL mesh directly
rexweb view housing.step
rexweb view bracket.stl

# Split below at 40% height with a custom label, keeping focus in the shell
rexweb view plots/latency.svg --split below --ratio 40 --label "Latency" --no-focus

# Reuse an existing viewer pane in the current tab (or create one if none exists)
rexweb view dist/index.html --reuse

# Open a PDF, video, or directory in a new tab
rexweb view docs/spec.pdf --tab "Spec"
rexweb view output/demo.mp4 --tab "Recording"

# Update a specific viewer block ID in place
rexweb view updated-chart.png -b "$viewer_block" --json
```

Relative paths resolve from your current working directory and must stay inside the workspace root. Under `-isolation host`, absolute paths outside the workspace also work; that viewer serves only the file's own directory and its subdirectories. In a sandbox, copy outside files into the workspace first. Viewer panes watch workspace files by default and reload automatically when a file changes; pass `--no-watch` to disable automatic reload, or run `rexweb reload [BLOCK]` to force a refresh.

External `http://` and `https://` URLs follow the server's `-viewer-policy` (`workspace`, `trusted-url`, `loopback-url`, or `any-url`). Under the default `trusted-url` policy, sandboxed shells can view workspace files and directories while external URLs require `-isolation host` or browser UI initiation.

## Built-in STL viewing & custom HTML with baked-in Three.js (`0.188.0`)

`rexweb` bakes `three@0.188.0` directly into the server binary. You can use it in two ways without internet access, npm installs, or external CDNs:

1. **Direct `.step` / `.stp` / `.igs` / `.iges` and `.stl` viewing**: `rexweb view part.step` tessellates STEP (AP203/AP214/AP242) and IGES 5.3 B-Rep models in a lazy WebAssembly worker with smooth surface normals, per-part CAD colours, solid/triangle counts, and `W×H×D` millimetre dimensions; `rexweb view model.stl` renders binary or ASCII STL meshes in the same WebGL2 CAD viewport (`Wire` / `Spin` / `Reset`). Regenerating the file reloads the mesh automatically.
2. **Custom interactive HTML visualisations beyond STL**: Any HTML file opened in `rexweb view` (at any directory depth) can import `./_vendor/three/three.module.js` and `./_vendor/three/addons.js` (`OrbitControls`, `STLLoader`, `STLExporter`, `OBJLoader`, `GLTFLoader`, `PLYLoader`, `RoomEnvironment`) to build:
   - 3D scatter plots, surface/terrain meshes, point clouds, and scientific or financial visualisations
   - Multi-part CAD/GLTF/OBJ/PLY assemblies, procedural geometry, and robotics/kinematics previews
   - Custom GLSL fragment/vertex shader playgrounds, raymarching scenes, and particle simulations
   - Interactive 3D network topologies, force-directed graphs, spatial architecture views, and game/physics prototypes

### Minimal self-contained Three.js HTML template

Write an HTML file anywhere in the workspace and run `rexweb view scene.html`:

```html
<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <script type="importmap">
  {
    "imports": {
      "three": "./_vendor/three/three.module.js",
      "three/addons": "./_vendor/three/addons.js"
    }
  }
  </script>
</head>
<body style="margin:0;overflow:hidden;background:#0d1117">
  <script type="module">
    import * as THREE from "three";
    import { OrbitControls, RoomEnvironment } from "three/addons";

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "low-power" });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    renderer.setSize(innerWidth, innerHeight);
    document.body.append(renderer.domElement);

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 100);
    camera.position.set(2.5, 1.8, 3.2);
    const controls = new OrbitControls(camera, renderer.domElement);

    const mesh = new THREE.Mesh(
      new THREE.TorusKnotGeometry(0.7, 0.24, 160, 24),
      new THREE.MeshStandardMaterial({ color: 0x58a6ff, metalness: 0.35, roughness: 0.25 }),
    );
    scene.add(mesh);

    addEventListener("resize", () => {
      camera.aspect = innerWidth / innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(innerWidth, innerHeight);
    });
    const clock = new THREE.Clock();
    renderer.setAnimationLoop(() => {
      const dt = Math.min(0.05, clock.getDelta());
      mesh.rotation.y += 0.3 * dt;
      controls.update();
      renderer.render(scene, camera);
    });
  </script>
</body>
</html>
```

Run `rexweb vendor` (or `rexweb vendor --json`) to inspect the baked-in library paths and exported classes.

## Inspect and manage blocks

```sh
rexweb files [dir] [--target BLOCK|split|tab] [--filter QUERY] [--depth N]
rexweb blocks
rexweb blocks --json
rexweb reload "$viewer_block"
rexweb vendor
```

When the `rex` CLI is also installed (in `-isolation host` or over the native Rex socket), standard `rex` block commands work with `io.github.rcarmo.rexweb.viewer`:

```sh
rex block types
rex block ls -s "$REX_SESSION"
rex block inspect -s "$REX_SESSION" "$viewer_block"
rex block call -s "$REX_SESSION" -b "$viewer_block" state
rex block call -s "$REX_SESSION" -b "$viewer_block" open '{"path":"scene.html"}'
rex block call -s "$REX_SESSION" -b "$viewer_block" reload
rex block close -s "$REX_SESSION" "$viewer_block"
```
