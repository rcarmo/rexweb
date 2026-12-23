export class Model {
  constructor(
    bytes: Uint8Array | number[],
    relative: number,
    angle_deg: number,
  );
  export(format: "glb" | "stl" | "obj" | "ply" | "3mf"): Uint8Array;
  info(): string;
  free(): void;
}

export function version(): string;

export default function init(options?: {
  module_or_path?:
    RequestInfo | URL | Response | BufferSource | WebAssembly.Module;
}): Promise<unknown>;
