import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import init, { Model } from "../vendor/stepwright/stepwright_wasm.js";
import { extractStepGlbMesh } from "../src/step-glb";

const wasmLoaded = (async () => {
  const bytes = await Bun.file(
    resolve(import.meta.dir, "../vendor/stepwright/stepwright_wasm_bg.wasm"),
  ).arrayBuffer();
  await init({ module_or_path: bytes });
})();

function makeCylinderStep(withColour: boolean): Uint8Array {
  const styleBlock = withColour
    ? [
        "#61 = COLOUR_RGB('coral',0.9,0.35,0.2);",
        "#62 = FILL_AREA_STYLE_COLOUR('',#61);",
        "#63 = FILL_AREA_STYLE('',(#62));",
        "#64 = SURFACE_SIDE_STYLE('',(#63));",
        "#65 = SURFACE_STYLE_USAGE(.BOTH.,#64);",
        "#66 = PRESENTATION_STYLE_ASSIGNMENT((#65));",
        "#67 = STYLED_ITEM('',(#66),#57);",
      ].join("\n")
    : "";

  const src = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Test Cylinder'),'2;1');
FILE_NAME('cyl.step','2026-12-23T00:00:00',(''),(''),'rexweb','rexweb','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('automotive design');
#2 = APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#1);
#3 = PRODUCT_CONTEXT('',#1,'mechanical');
#4 = PRODUCT('Pin','Pin','',(#3));
#5 = PRODUCT_DEFINITION_FORMATION('','',#4);
#6 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#7 = PRODUCT_DEFINITION('design','',#5,#6);
#8 = PRODUCT_DEFINITION_SHAPE('','',#7);
#9 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
#10 = ( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) );
#11 = ( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() );
#12 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#9,'distance_accuracy_value','');
#13 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#9,#10,#11)) REPRESENTATION_CONTEXT('','3D') );
#20 = CARTESIAN_POINT('',(0.,0.,0.));
#21 = CARTESIAN_POINT('',(0.,0.,30.));
#22 = CARTESIAN_POINT('',(10.,0.,0.));
#23 = CARTESIAN_POINT('',(10.,0.,30.));
#24 = DIRECTION('',(0.,0.,1.));
#25 = DIRECTION('',(0.,0.,-1.));
#26 = DIRECTION('',(1.,0.,0.));
#27 = AXIS2_PLACEMENT_3D('',#20,#24,#26);
#28 = AXIS2_PLACEMENT_3D('',#21,#24,#26);
#29 = VERTEX_POINT('',#22);
#30 = VERTEX_POINT('',#23);
#31 = CIRCLE('',#27,10.);
#32 = CIRCLE('',#28,10.);
#33 = VECTOR('',#24,1.);
#34 = LINE('',#22,#33);
#35 = EDGE_CURVE('',#29,#29,#31,.T.);
#36 = EDGE_CURVE('',#30,#30,#32,.T.);
#37 = EDGE_CURVE('',#29,#30,#34,.T.);
#38 = ORIENTED_EDGE('',*,*,#35,.F.);
#39 = ORIENTED_EDGE('',*,*,#37,.T.);
#40 = ORIENTED_EDGE('',*,*,#36,.T.);
#41 = ORIENTED_EDGE('',*,*,#37,.F.);
#42 = ORIENTED_EDGE('',*,*,#35,.T.);
#43 = ORIENTED_EDGE('',*,*,#36,.F.);
#44 = EDGE_LOOP('',(#42));
#45 = EDGE_LOOP('',(#43));
#46 = EDGE_LOOP('',(#38,#39,#40,#41));
#47 = FACE_OUTER_BOUND('',#44,.T.);
#48 = FACE_OUTER_BOUND('',#45,.T.);
#49 = FACE_OUTER_BOUND('',#46,.T.);
#50 = PLANE('',#27);
#51 = PLANE('',#28);
#52 = CYLINDRICAL_SURFACE('',#27,10.);
#53 = ADVANCED_FACE('',(#47),#50,.F.);
#54 = ADVANCED_FACE('',(#48),#51,.T.);
#55 = ADVANCED_FACE('',(#49),#52,.T.);
#56 = CLOSED_SHELL('',(#53,#54,#55));
#57 = MANIFOLD_SOLID_BREP('PinBody',#56);
#58 = ADVANCED_BREP_SHAPE_REPRESENTATION('',(#57),#13);
#60 = SHAPE_DEFINITION_REPRESENTATION(#8,#58);
${styleBlock}
ENDSEC;
END-ISO-10303-21;
`;
  return new TextEncoder().encode(src);
}

describe("STEP B-Rep tessellation & GLB mesh extractor", () => {
  test("tessellates coloured AP214 solid with smooth normals, mm bounds, and RGB attributes", async () => {
    await wasmLoaded;
    const model = new Model(makeCylinderStep(true), 0.001, 20);
    const info = model.info();
    const glb = model.export("glb");
    model.free();

    const mesh = extractStepGlbMesh(glb, info);
    expect(mesh.solids).toBe(1);
    expect(mesh.instances).toBe(1);
    expect(mesh.triangles).toBeGreaterThanOrEqual(100);
    expect(mesh.vertices.length).toBe(mesh.triangles * 18);
    expect(mesh.size[0]).toBeCloseTo(20, 0);
    expect(mesh.size[1]).toBeCloseTo(30, 0);
    expect(mesh.size[2]).toBeCloseTo(20, 0);

    // Base sits flush on y = 0 and all normals have unit length.
    let minY = Infinity;
    for (let i = 0; i < mesh.vertices.length; i += 6) {
      if (mesh.vertices[i + 1] < minY) minY = mesh.vertices[i + 1];
      const nLen = Math.hypot(
        mesh.vertices[i + 3],
        mesh.vertices[i + 4],
        mesh.vertices[i + 5],
      );
      expect(nLen).toBeCloseTo(1, 4);
    }
    expect(minY).toBeCloseTo(0, 5);

    expect(mesh.colors).toBeDefined();
    expect(mesh.colors?.length).toBe(mesh.triangles * 12);
    expect(Array.from(mesh.colors!.slice(0, 4))).toEqual([230, 89, 51, 255]);
  });

  test("omits colour buffer for uncoloured STEP solids so theme accent applies", async () => {
    await wasmLoaded;
    const model = new Model(makeCylinderStep(false), 0.001, 20);
    const info = model.info();
    const glb = model.export("glb");
    model.free();

    const mesh = extractStepGlbMesh(glb, info);
    expect(mesh.solids).toBe(1);
    expect(mesh.triangles).toBeGreaterThanOrEqual(100);
    expect(mesh.colors).toBeUndefined();
  });
});
