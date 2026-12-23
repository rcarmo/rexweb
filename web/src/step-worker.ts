import init, { Model } from "../vendor/stepwright/stepwright_wasm.js";
import { extractStepGlbMesh } from "./step-glb";

export interface StepWorkerRequest {
  bytes: ArrayBuffer;
  wasmUrl: string;
}

export type StepWorkerResponse =
  | {
      ok: true;
      vertices: ArrayBuffer;
      colors?: ArrayBuffer;
      triangles: number;
      size: [number, number, number];
      normHeight: number;
      solids: number;
      instances: number;
    }
  | {
      ok: false;
      error: string;
    };

const DEFAULT_RELATIVE_TOLERANCE = 0.001;
const DEFAULT_ANGLE_DEGREES = 20;

let wasmReady: Promise<unknown> | undefined;

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<StepWorkerRequest>) => void) | null;
  postMessage(message: StepWorkerResponse, transfer?: Transferable[]): void;
};

async function handleMessage(
  ev: MessageEvent<StepWorkerRequest>,
): Promise<void> {
  let model: Model | undefined;
  try {
    const { bytes, wasmUrl } = ev.data;
    if (!wasmReady) {
      wasmReady = init({ module_or_path: wasmUrl });
    }
    await wasmReady;
    model = new Model(
      new Uint8Array(bytes),
      DEFAULT_RELATIVE_TOLERANCE,
      DEFAULT_ANGLE_DEGREES,
    );
    const infoJson = model.info();
    const glb = model.export("glb");
    model.free();
    model = undefined;

    const extracted = extractStepGlbMesh(glb, infoJson);
    const transfer: Transferable[] = [extracted.vertices.buffer];
    let colorBuf: ArrayBuffer | undefined;
    if (extracted.colors) {
      colorBuf = extracted.colors.buffer as ArrayBuffer;
      transfer.push(colorBuf);
    }
    workerScope.postMessage(
      {
        ok: true,
        vertices: extracted.vertices.buffer as ArrayBuffer,
        colors: colorBuf,
        triangles: extracted.triangles,
        size: extracted.size,
        normHeight: extracted.normHeight,
        solids: extracted.solids,
        instances: extracted.instances,
      },
      transfer,
    );
  } catch (err) {
    model?.free();
    workerScope.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

workerScope.onmessage = (ev: MessageEvent<StepWorkerRequest>) => {
  void handleMessage(ev);
};
