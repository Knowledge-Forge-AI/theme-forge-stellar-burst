import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { runSceneCli } from "../src/scene-cli.js";
import { decodeStrictPng, loadRasterCapability } from "../src/brand/raster-capability.js";
import { computeSha256 } from "../src/digests.js";
import {
  canonicalRasterDerivativeRecipeJson, computeRasterDerivativeRecipeDigest, createRasterDerivativeRecipe,
  decodeWebpForTrace, probeMagickDerivativeCapability, renderRasterDerivative, validateRasterDerivativeAreaRecipe, validateRasterDerivativeRecipe, verifyRasterDerivativeOutput,
} from "../src/illustration/derivative.js";
import { resolvePreset } from "../src/scene/constants.js";
import { compactCanonicalPathOperands, decodeContourPair, encodeContourPair } from "../src/scene/path-canonical.js";
import type { JsonResultEnvelope, SceneJsonData, SceneValidateJsonData, SceneWebpJsonData } from "../src/json.js";
import { compileScene, traceRasterScene } from "../src/scene/index.js";
import { rgbaPng } from "./brand/raster-test-helper.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function makeTestDir(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "tfsb-scene-cli-")));
  roots.push(dir);
  return dir;
}

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("compound contour metadata", () => {
  const pair = {
    retained: { id: "lower", d: "M 0 12 Q 4 16 8 12 Z" },
    split: { id: "upper", d: "M 0 2 C 3 0 5 0 8 2 Z M 2 2 L 3 3 Z" },
    axis: "y" as const,
    cut: 8,
  };

  it("restores independent IDs and canonical whole paths from one paint operation", () => {
    const encoded = encodeContourPair(pair);
    expect(encoded).toEqual({
      attribute: "1:lower:upper:1:2:y:8",
      d: "M0 12Q4 16 8 12ZM0 2C3 0 5 0 8 2ZM2 2L3 3Z",
    });
    const restored = decodeContourPair("lower", encoded!.attribute, encoded!.d);
    expect(restored).toEqual({
      ...pair,
      retained: { id: "lower", d: "M0 12Q4 16 8 12Z" },
      split: { id: "upper", d: "M0 2C3 0 5 0 8 2ZM2 2L3 3Z" },
    });
    expect(encodeContourPair(restored!)).toEqual(encoded);
  });

  it("retains canonical paint when fitted source elides signed operand separators", () => {
    const source = {
      retained: { id: "right", d: "M70 19q14 -26 28 0q-14 25 -28 0Z" },
      split: { id: "left", d: "M-3 4L-3 6L-2 5Z" },
      axis: "x" as const,
      cut: 57,
    };
    const retained = compactCanonicalPathOperands(source.retained.d);
    const split = compactCanonicalPathOperands(source.split.d);
    expect(retained).not.toBe(source.retained.d);
    expect(split).toBe(source.split.d);
    const canonical = encodeContourPair(source);
    expect(canonical).toBeDefined();
    expect(encodeContourPair({
      ...source, retained: { ...source.retained, d: retained }, split: { ...source.split, d: split },
    })).toEqual(canonical);
    expect(decodeContourPair(source.retained.id, canonical!.attribute, canonical!.d)).toEqual(source);
  });

  it("does not accept IDs, accountings or geometry that cannot round trip", () => {
    const encoded = encodeContourPair(pair)!;
    const invalidMetadata = [
      "2:lower:upper:1:2:y:8",
      "1:different:upper:1:2:y:8",
      "1:lower:lower:1:2:y:8",
      "1:lower:upper\n:1:2:y:8",
      "1:lower:upper:01:2:y:8",
      "1:lower:upper:1:1:y:8",
      "1:lower:upper:2:1:y:8",
      "1:lower:upper:1:2:x:8",
      "1:lower:upper:1:2:y:12",
      "1:lower:upper:1:2:y:8:unexpected",
    ];
    for (const attribute of invalidMetadata) {
      expect(decodeContourPair("lower", attribute, encoded.d)).toBeUndefined();
    }
    for (const d of ["", encoded.d + "garbage", encoded.d.replace("ZM", "Zm"), encoded.d.replace("Q4 16", "Q4 7")]) {
      expect(decodeContourPair("lower", encoded.attribute, d)).toBeUndefined();
    }
  });
});

describe("locality WebP argument validation", () => {
  const fixed = ["--locality-webp", "--output-width", "512"];
  const invalid = [
    ["--locality-webp"],
    ["--locality-webp", "--output-width", "384"],
    [...fixed, "--locality-webp"],
    [...fixed, "--quality", "100"],
    [...fixed, "--resize-filter", "Mitchell"],
    [...fixed, "--resample", "area"],
    [...fixed, "--rgb6"],
    [...fixed, "--sharp-chroma"],
  ];
  it.each(invalid.map(flags => ({ flags })))("rejects incompatible flags before opening input ($flags)", async ({ flags }) => {
    const dir = await makeTestDir();
    const run = capture();
    expect(await runSceneCli(["export-webp", "missing.svg", ...flags, "--expect-svg-digest",
      `sha256:${"a".repeat(64)}`, "--output", "out.webp", "--json"], dir, run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ status: "error", diagnostics: [{ code: "USAGE_ERROR" }] });
    expect(await readdir(dir)).toEqual([]);
  });
  it("rejects an undersized viewBox raster before export", async () => {
    const dir = await makeTestDir();
    const compiled = compileScene({
      schema: "tfsb.vector-scene-v1", compatibility: 1, compilerLevel: 1, profile: "illustration",
      artboard: { width: 1024, height: 1536, viewBox: [0, 0, 256, 384], policy: "contain" },
      accessibility: { mode: "decorative" },
      elements: [{ type: "path", id: "ink", d: "M 4 5 L 23 11 L 11 89 Z",
        presentation: { fill: { type: "solid", color: "#6366ff" } } }],
    }, { compactPaths: true });
    if (!compiled.ok) throw new Error("Expected canonical SVG fixture.");
    const bytes = Buffer.from(compiled.value.svg);
    await writeFile(join(dir, "source.svg"), bytes);
    const run = capture();
    expect(await runSceneCli(["export-webp", "source.svg", "--expect-svg-digest", computeSha256(bytes),
      "--viewbox-size", "--locality-webp", "--output-width", "512", "--output", "out.webp", "--json"],
    dir, run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ status: "error", diagnostics: [{ code: "SCENE_WEBP_SIZE_INVALID" }] });
    expect(await readdir(dir)).toEqual(["source.svg"]);
  });

});

describe("fine-alpha trace admission", () => {
  const required = ["--native-detail", "--preserve-alpha"];
  const rejected = [
    ...["trace-png", "trace-webp"].flatMap(action => [
      ["--fine-alpha"],
      ["--recover-faint-edges", ...required],
      ["--recover-faint-edges", "--recover-faint-edges", "--fine-alpha", ...required],
      ["--recover-faint-edges=true", "--fine-alpha", ...required],
      ["--fine-alpha", "--native-detail"],
      ["--fine-alpha", "--preserve-alpha"],
      ["--fine-alpha", "--preserve-alpha", "--regular"],
      ["--fine-alpha", "--preserve-alpha", "--high-detail"],
      ["--fine-alpha", ...required, "--regular"],
      ["--fine-alpha", ...required, "--high-detail"],
      ["--fine-alpha", ...required, "--fine-alpha"],
      ["--fine-alpha=true", ...required],
      ["--fine-alpha=false", ...required],
      ["--fine-alpha", "true", ...required],
      ["--fine-alpha", ...required, "--dense-palette"],
      ["--fine-alpha", ...required, "--fit-source-colors"],
      ["--fine-alpha", ...required, "--exclude-detail", "missing.json"],
      ["--fine-alpha", ...required, "--dry-run"],
    ].map(flags => ({ action, flags }))),
    ...["validate", "inspect", "compile", "rasterize", "export-webp", "revise", "import-svg"]
      .flatMap(action => [
        { action, flags: ["--fine-alpha"] },
        { action, flags: ["--recover-faint-edges"] },
      ]),
  ];
  for (const json of [false, true]) {
    it.each(rejected)(`rejects invalid fine-alpha arguments before file processing (json ${json}, %#)`, async ({ action, flags }) => {
      const dir = await makeTestDir();
      const run = capture();
      expect(await runSceneCli([action, "missing.input", ...flags, "--output", "missing-parent/out.json",
        ...(json ? ["--json"] : [])], dir, run.io)).toBe(1);
      if (json) {
        expect(JSON.parse(run.stdout())).toMatchObject({ status: "error", data: null, diagnostics: [{ code: "USAGE_ERROR" }] });
        expect(run.stderr()).toBe("");
      } else {
        expect(run.stdout()).toBe("");
        expect(run.stderr()).toContain("USAGE_ERROR:");
      }
      expect(await readdir(dir)).toEqual([]);
    });
  }

  it.each(["trace-png", "trace-webp"])("admits explicit fine-alpha prerequisites in either order for %s", async action => {
    const dir = await makeTestDir();
    for (const flags of [["--fine-alpha", ...required], [...required, "--fine-alpha"],
      ["--preserve-alpha", "--fine-alpha", "--native-detail"]]) {
      const run = capture();
      expect(await runSceneCli([action, "missing.input", ...flags, "--output", "out.json", "--json"], dir, run.io)).toBe(1);
      expect(JSON.parse(run.stdout()).diagnostics[0].code).toBe("SCENE_FILE_INVALID");
      expect(await readdir(dir)).toEqual([]);
    }
  });

  for (const format of ["png", "webp"] as const) {
    it(`decodes generated ${format} and publishes the fine-alpha scene through the CLI`, async ({ skip }) => {
      const dir = await makeTestDir();
      const png = rgbaPng(5, 1, Uint8Array.of(0, 255, 0, 0, 220, 40, 20, 8, 220, 40, 20, 12, 220, 40, 20, 255, 220, 40, 20, 7));
      let bytes: Uint8Array = png;
      let pixels = decodeStrictPng(png);
      if (format === "webp") {
        const encoder = await probeMagickDerivativeCapability();
        if (!encoder.available) { skip("Qualified ImageMagick required for generated WebP decoding."); return; }
        const recipe = createRasterDerivativeRecipe({
          recipeId: "fine-alpha-test", recipeRevision: 1, sourceSha256: computeSha256(png), sourceMime: "image/png",
          processor: encoder.processor,
          output: { mime: "image/webp", width: 5, height: 1, fit: "contain-pad", colorSpace: "srgb", metadata: "stripped",
            alpha: "preserve", quality: 100, method: 6, filter: "Lanczos" },
        });
        bytes = (await renderRasterDerivative(png, recipe)).bytes;
        pixels = decodeStrictPng((await decodeWebpForTrace(bytes, 4_194_304)).bytes);
      }
      await writeFile(join(dir, `source.${format}`), bytes);
      const args = [`trace-${format}`, `source.${format}`, "--fine-alpha", ...required,
        "--reserve-elements", "1", "--output", "fine.json"];
      const run = capture();
      expect(await runSceneCli([...args, "--json"], dir, run.io), run.stdout()).toBe(0);
      const report = JSON.parse(run.stdout());
      expect(report).toMatchObject({ status: "ok", data: { action: `trace-${format}`, written: true } });
      // The existing result schema reports the output digest and metrics; it does not echo trace flags.
      expect(report.data.fineAlpha).toBeUndefined();
      expect(report.data.sourceSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      const serialized = await readFile(join(dir, "fine.json"), "utf8");
      const scene = JSON.parse(serialized);
      expect(report.data.outputSha256).toBe(createHash("sha256").update(serialized).digest("hex"));
      expect(scene).toEqual(traceRasterScene(pixels, { nativeDetail: true, preserveAlpha: true, fineAlpha: true, reserveElements: 1 }));
      expect(scene.elements.map((element: { presentation: { fillOpacity?: number } }) => element.presentation.fillOpacity ?? 1))
        .toEqual([8 / 255, 12 / 255, 1]);
      expect(compileScene(scene).ok).toBe(true);
      if (format === "webp") expect(report.data.decodedPngSha256).toMatch(/^sha256:/);
      const repeated = capture();
      expect(await runSceneCli(args, dir, repeated.io)).toBe(1);
      expect(repeated.stderr()).toContain("SCENE_PUBLISH_TARGET_EXISTS");
      expect(await readFile(join(dir, "fine.json"), "utf8")).toBe(serialized);
      const text = capture();
      expect(await runSceneCli(args.map(arg => arg === "fine.json" ? "text.json" : arg), dir, text.io)).toBe(0);
      expect(text.stdout()).toContain("Traced scene: text.json");
      const recovery = capture();
      const recoveryArgs = args.map(arg => arg === "fine.json" ? "edges.json" : arg);
      expect(await runSceneCli([...recoveryArgs, "--recover-faint-edges", "--json"], dir, recovery.io),
        recovery.stdout()).toBe(0);
      const recovered = JSON.parse(await readFile(join(dir, "edges.json"), "utf8"));
      const expectedRecovery = traceRasterScene(pixels, {
        nativeDetail: true, preserveAlpha: true, fineAlpha: true, recoverFaintEdges: true, reserveElements: 1,
      });
      expect(recovered).toEqual(expectedRecovery);
      expect(recovered.elements[0]).toMatchObject({ type: "path", d: expect.stringContaining("M4 0") });
      expect(recovered.elements.slice(1)).toEqual(scene.elements.slice(1));
      expect(compileScene(recovered).ok).toBe(true);
    });
  }

  it("refuses an insufficient fine-alpha paint budget without publishing output", async () => {
    const dir = await makeTestDir();
    const width = 16, height = 16;
    const rgba8 = Uint8Array.from({ length: width * height * 4 }, (_, i) => [220, 40, 20, 253][i % 4]!);
    await writeFile(join(dir, "source.png"), rgbaPng(width, height, rgba8));
    const run = capture();
    expect(await runSceneCli(["trace-png", "source.png", "--fine-alpha", ...required, "--reserve-elements", "1999",
      "--output", "refused.json", "--json"], dir, run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ data: null, diagnostics: [{ code: "SCENE_RASTER_TRACE_REJECTED" }] });
    expect(await readdir(dir)).toEqual(["source.png"]);
  });
});

const sampleValidScene = {
  schema: "tfsb.vector-scene-v1",
  compatibility: 1,
  compilerLevel: 1,
  profile: "illustration",
  artboard: {
    width: 1440,
    height: 720,
    viewBox: [0, 0, 1440, 720],
  },
  accessibility: {
    mode: "decorative",
  },
  elements: [
    {
      id: "rect-1",
      type: "rect",
      x: 20,
      y: 30,
      width: 200,
      height: 100,
      presentation: {
        fill: {
          type: "solid",
          color: "#4A90E2",
        },
      },
    },
  ],
};

it("enforces the exact UTF-8 byte cap on illustration compilations before publishing", async () => {
  const dir = await makeTestDir();
  const source = join(dir, "scene.json");
  const scene = {
    ...sampleValidScene,
    artboard: resolvePreset("hero"),
    accessibility: { mode: "labelled", title: `${"x".repeat(80)}é` },
    // Exponent notation keeps the JSON small while producing real SVG path data.
    elements: [
      ...Array.from({ length: 317 }, (_, i) => ({
        type: "path", id: `p${i}`, d: "M0 0" + "l1e-80 1e-80".repeat(300),
      })),
      { type: "path", id: "tail", d: "M0 0" + "l1e-80 1e-80".repeat(80) },
    ],
  };
  await writeFile(source, JSON.stringify(scene), "utf8");
  const accepted = capture();
  expect(await runSceneCli(
    ["compile", "scene.json", "--illustration-source", "--output", "exact.svg", "--json"], dir, accepted.io,
  )).toBe(0);
  expect((await readFile(join(dir, "exact.svg"))).byteLength).toBe(16_000_000);

  scene.accessibility.title += "x";
  await writeFile(source, JSON.stringify(scene), "utf8");
  for (const dryRun of [[], ["--dry-run"]]) {
    const rejected = capture();
    expect(await runSceneCli(
      ["compile", "scene.json", "--illustration-source", "--output", "over.svg", "--json", ...dryRun], dir, rejected.io,
    )).toBe(1);
    expect(JSON.parse(rejected.stdout())).toMatchObject({
      data: null, diagnostics: [{ code: "SCENE_ILLUSTRATION_SVG_LIMIT" }],
    });
    await expect(access(join(dir, "over.svg"))).rejects.toMatchObject({ code: "ENOENT" });
  }

  const generic = capture();
  expect(await runSceneCli(["compile", "scene.json", "--output", "generic.svg"], dir, generic.io)).toBe(0);
  expect((await readFile(join(dir, "generic.svg"))).byteLength).toBe(16_000_001);
});

it.each([
  ["compile", "--illustration-source", "--illustration-source"],
  ["compile", "--illustration-source=true"],
  ["validate", "--illustration-source"],
])("rejects invalid illustration-source arguments (%s %s)", async (action, ...flags) => {
  const cap = capture();
  expect(await runSceneCli([action, ...flags, "missing.json", "--json"], "/tmp", cap.io)).toBe(1);
  expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("USAGE_ERROR");
});

const sampleInvalidScene = {
  schema: "tfsb.vector-scene-v1",
  compatibility: 1,
  compilerLevel: 1,
  profile: "illustration",
  artboard: {
    width: 1440,
    height: 720,
    viewBox: [0, 0, 1440, 720],
  },
  accessibility: {
    mode: "decorative",
  },
  elements: [
    {
      id: "rect-1",
      type: "rect",
      x: 20,
      y: 30,
      width: -50, // invalid negative dimension
      height: 100,
    },
  ],
};

describe("tfsb scene CLI integration", () => {
  describe("export-webp recipe identifiers", () => {
    it.each(["artwork", "artwork-full", "artwork.responsive", "artwork_full", "artwork-2.v3_full", "a".repeat(128)])(
      "accepts an authored identifier before reading the input (%#)", async (recipeId) => {
        const dir = await makeTestDir();
        const run = capture();
        expect(await runSceneCli([
          "export-webp", "missing.svg", "--expect-svg-digest", "sha256:" + "0".repeat(64),
          "--output", "missing-parent/output.webp", "--recipe-id", recipeId, "--json",
        ], dir, run.io)).toBe(1);
        expect(JSON.parse(run.stdout())).toMatchObject({ data: null, diagnostics: [{ code: "SCENE_FILE_INVALID" }] });
        expect(await readdir(dir)).toEqual([]);
      },
    );

    it.each([
      ["--rgb6"],
      ["--resample", "area", "--rgb6", "--quality", "100"],
      ["--resample", "area", "--rgb6", "--sharp-chroma"],
      ["--resample", "area", "--rgb6", "--rgb6"],
    ].map(flags => ({ flags })))("rejects incompatible RGB6 options before file processing (%#)", async ({ flags }) => {
      const dir = await makeTestDir();
      const run = capture();
      expect(await runSceneCli([
        "export-webp", "missing.svg", ...flags, "--output-width", "384",
        "--expect-svg-digest", "sha256:" + "0".repeat(64), "--output", "image.webp", "--json",
      ], dir, run.io)).toBe(1);
      expect(JSON.parse(run.stdout())).toMatchObject({
        data: null, diagnostics: [{ code: "USAGE_ERROR", message: expect.stringContaining("--rgb6") }],
      });
      expect(await readdir(dir)).toEqual([]);
    });

    const malformedIds = [
      "a".repeat(129), "Artwork-fixture", "2artwork-fixture", "-artwork-fixture", "artwork-fixture-",
      "artwork--fixture", "artwork._fixture", "artwork/fixture", "artwork:fixture",
      " artwork-fixture", "artwork-fixture ", "artwork fixture", "artwork\tfixture", "artwork\nfixture",
      "artwork\u0000fixture", "artwork\u007ffixture", "artwork\ud800fixture", "artwork\udffffixture",
      "artwork-é", "artwork-e\u0301", "artwork-😀",
      "sk-fixture", "pk-fixture", "rk-fixture", "token-fixture", "secret-fixture", "bearer-fixture", "api-key-fixture",
      "artwork-sk-" + "a".repeat(20), "artwork-ghp_" + "a".repeat(20), "artwork-github_pat_" + "a".repeat(20),
    ];
    const rejectedArgs = [
      ...malformedIds.map((value) => ({ action: "export-webp", flags: ["--recipe-id", value], values: [value] })),
      { action: "export-webp", flags: ["--recipe-id"], values: [] },
      { action: "export-webp", flags: ["--recipe-id", ""], values: [] },
      { action: "export-webp", flags: ["--recipe-id", "--sharp-chroma"], values: [] },
      { action: "export-webp", flags: ["--recipe-id", "artwork-first", "--recipe-id", "artwork-second"], values: ["artwork-first", "artwork-second"] },
      { action: "export-webp", flags: ["--recipe-id=secret-fixture"], values: ["secret-fixture"] },
      ...["validate", "inspect", "compile", "rasterize", "revise", "import-svg", "trace-png", "trace-webp"].flatMap((action) => [
        { action, flags: ["--recipe-id", "artwork-wrong-action"], values: ["artwork-wrong-action"] },
        { action, flags: ["--recipe-id=secret-fixture"], values: ["secret-fixture"] },
      ]),
    ];
    for (const json of [false, true]) {
      it.each(rejectedArgs)(`rejects recipe ID arguments before file processing without disclosure (json: ${json}, %#)`, async ({ action, flags, values }) => {
        const dir = await makeTestDir();
        const run = capture();
        expect(await runSceneCli([
          action, "missing.svg", ...flags, "--expect-svg-digest", "sha256:" + "0".repeat(64),
          "--output", "missing-parent/output.webp", ...(json ? ["--json"] : []),
        ], dir, run.io)).toBe(1);
        if (json) {
          expect(JSON.parse(run.stdout())).toMatchObject({ data: null, diagnostics: [{ code: "USAGE_ERROR", message: expect.stringContaining("--recipe-id") }] });
          expect(run.stderr()).toBe("");
        } else {
          expect(run.stdout()).toBe("");
          expect(run.stderr()).toContain("USAGE_ERROR:");
        }
        for (const value of values) {
          for (const stream of [run.stdout(), run.stderr()]) {
            expect(stream).not.toContain(value);
            expect(stream).not.toContain(JSON.stringify(value).slice(1, -1));
          }
        }
        // Both the input and destination parent are absent: argument rejection
        // must win over file/renderer errors and must create no output state.
        expect(await readdir(dir)).toEqual([]);
      });
    }
  });

  it.each([
    ["export-webp", ["--resize-filter", "Catrom", "--output-width", "512"], false],
    ["export-webp", ["--output-width", "512", "--resize-filter", "Mitchell"], false],
    ["export-webp", ["--output-width", "512", "--resize-filter", "Lanczos"], false],
    ["export-webp", ["--output-width", "512", "--resize-filter", "Box"], false],
    ["export-webp", ["--resize-filter", "Box"], true],
    ["export-webp", ["--resize-filter", "Catrom"], true],
    ["export-webp", ["--viewbox-size", "--resize-filter", "Catrom"], true],
    ["export-webp", ["--output-width", "512", "--resize-filter"], true],
    ["export-webp", ["--output-width", "512", "--resize-filter", "Triangle"], true],
    ["export-webp", ["--output-width", "512", "--resize-filter", "catrom"], true],
    ["export-webp", ["--output-width", "512", "--resize-filter", "Catrom", "--resize-filter", "Lanczos"], true],
    ["rasterize", ["--resize-filter", "Catrom"], true],
    ["compile", ["--resize-filter", "Lanczos"], true],
  ] as const)("validates a WebP resize filter (%s %j)", async (action, options, rejected) => {
    const dir = await makeTestDir();
    const run = capture();
    expect(await runSceneCli([action, "missing.svg", ...options, "--expect-svg-digest", "sha256:" + "0".repeat(64),
      "--output", "output.webp", "--json"], dir, run.io)).toBe(1);
    const result = JSON.parse(run.stdout());
    expect(result).toMatchObject({
      data: null, diagnostics: [{ code: rejected ? "USAGE_ERROR" : "SCENE_FILE_INVALID" }],
    });
    if (rejected) expect(result.diagnostics[0].message).toContain("--resize-filter");
  });

  for (const sharpChroma of [false, true]) {
    it(`exports reviewed SVG with every resize filter and bound receipts (sharp chroma: ${sharpChroma})`, async ({ skip }) => {
      const raster = await loadRasterCapability();
      const encoder = await probeMagickDerivativeCapability();
      if (!raster.available || !encoder.available) { skip("Qualified rasterizer and ImageMagick required."); return; }
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify({
        ...sampleValidScene,
        artboard: { width: 48, height: 32, viewBox: [0, 0, 24, 16] },
        elements: [
          { ...sampleValidScene.elements[0], x: 1, y: 1, width: 11, height: 15 },
          { id: "detail", type: "path", d: "M 0 2 L 23 14", presentation: { stroke: { type: "solid", color: "#E23040" }, strokeWidth: 1 } },
        ],
      }));
      const compiled = capture();
      expect(await runSceneCli(["compile", "scene.json", "--output", "source.svg", "--json"], dir, compiled.io)).toBe(0);
      const { svgDigest } = JSON.parse(compiled.stdout()).data.receipt;
      const rasterized = capture();
      expect(await runSceneCli(["rasterize", "source.svg", "--svg-source", "--expect-svg-digest", svgDigest,
        "--output", "source.png", "--json"], dir, rasterized.io)).toBe(0);
      const png = await readFile(join(dir, "source.png"));
      for (const filter of ["Lanczos", "Catrom", "Mitchell", "Box"]) {
        const run = capture();
        expect(await runSceneCli(["export-webp", "source.svg", "--expect-svg-digest", svgDigest,
          "--output", `${filter}.webp`, "--output-width", "12", "--resize-filter", filter,
          "--quality", "96", ...(sharpChroma ? ["--sharp-chroma"] : []), "--json"], dir, run.io)).toBe(0);
        const data = JSON.parse(run.stdout()).data as SceneWebpJsonData;
        const bytes = await readFile(join(dir, `${filter}.webp`));
        expect(data).toMatchObject({
          written: true, svgDigest, pngDigest: computeSha256(png), rasterWidth: 48, rasterHeight: 32,
          recipe: { schemaVersion: sharpChroma ? 2 : 1, sourceSha256: computeSha256(png), output: { filter, width: 12, height: 8, quality: 96 } },
          receipt: { sourceSha256: computeSha256(png), recipeDigest: data.recipe.recipeDigest,
            outputSha256: computeSha256(bytes), byteLength: bytes.length, width: 12, height: 8 },
        });
        const replayed = await renderRasterDerivative(png, data.recipe);
        expect(Buffer.from(replayed.bytes)).toEqual(bytes);
        expect(verifyRasterDerivativeOutput(replayed, data.recipe)).toEqual(data.receipt);
      }

      for (const responsive of [false, true]) {
        const name = responsive ? "responsive" : "full";
        const recipeId = `artwork-${name}`;
        const width = responsive ? 12 : 48;
        const height = responsive ? 8 : 32;
        const results: SceneWebpJsonData[] = [];
        const buffers: Buffer[] = [];
        for (const [suffix, id] of [["default", undefined], ["explicit", "scene-webp"], ["custom", recipeId]] as const) {
          const output = `${name}-${suffix}.webp`;
          const run = capture();
          expect(await runSceneCli([
            "export-webp", "source.svg", "--expect-svg-digest", svgDigest, "--output", output,
            ...(responsive ? ["--output-width", "12", "--resize-filter", "Catrom", "--quality", "96"] : []),
            ...(sharpChroma ? ["--sharp-chroma"] : []), ...(id === undefined ? [] : ["--recipe-id", id]), "--json",
          ], dir, run.io)).toBe(0);
          expect(run.stderr()).toBe("");
          const data = JSON.parse(run.stdout()).data as SceneWebpJsonData;
          const bytes = await readFile(join(dir, output));
          expect(data).toMatchObject({
            written: true, svgDigest, pngDigest: computeSha256(png), rasterWidth: 48, rasterHeight: 32,
            recipe: {
              recipeId: id ?? "scene-webp", recipeRevision: 1, schemaVersion: sharpChroma ? 2 : 1,
              sourceSha256: computeSha256(png), sourceMime: "image/png", processor: encoder.processor,
              output: { mime: "image/webp", width, height, fit: "contain-pad", colorSpace: "srgb", metadata: "stripped",
                alpha: "preserve", quality: responsive ? 96 : 94, method: 6, filter: responsive ? "Catrom" : "Lanczos" },
            },
            receipt: { sourceSha256: computeSha256(png), recipeDigest: data.recipe.recipeDigest,
              outputSha256: computeSha256(bytes), byteLength: bytes.length, width, height, alpha: "has-alpha" },
          });
          expect(data.recipe.recipeDigest).toBe(computeRasterDerivativeRecipeDigest(data.recipe));
          results.push(data);
          buffers.push(bytes);
        }
        const [omitted, explicit, custom] = results as [SceneWebpJsonData, SceneWebpJsonData, SceneWebpJsonData];
        expect(buffers[1]).toEqual(buffers[0]);
        expect(buffers[2]).toEqual(buffers[0]);
        expect(canonicalRasterDerivativeRecipeJson(explicit.recipe)).toBe(canonicalRasterDerivativeRecipeJson(omitted.recipe));
        expect(JSON.stringify(explicit.receipt)).toBe(JSON.stringify(omitted.receipt));
        expect(custom.recipe.recipeDigest).not.toBe(omitted.recipe.recipeDigest);
        expect(custom.receipt.recipeDigest).toBe(custom.recipe.recipeDigest);
        expect(custom.receipt.receiptDigest).not.toBe(omitted.receipt.receiptDigest);
        expect({ ...custom.recipe, recipeId: omitted.recipe.recipeId, recipeDigest: omitted.recipe.recipeDigest }).toEqual(omitted.recipe);
        expect({ ...custom.receipt, recipeDigest: omitted.receipt.recipeDigest, receiptDigest: omitted.receipt.receiptDigest }).toEqual(omitted.receipt);
        const replayed = await renderRasterDerivative(png, custom.recipe);
        expect(Buffer.from(replayed.bytes)).toEqual(buffers[2]);
        expect(verifyRasterDerivativeOutput(replayed, custom.recipe)).toEqual(custom.receipt);

        // Reconstruct the pre-option recipe definition through the canonical API,
        // independently of the recipe returned by the CLI.
        const originalBase = {
          recipeId: "scene-webp", recipeRevision: 1, sourceSha256: computeSha256(png), sourceMime: "image/png",
          processor: encoder.processor,
          output: { mime: "image/webp", width, height, fit: "contain-pad", colorSpace: "srgb", metadata: "stripped",
            alpha: "preserve", quality: responsive ? 96 : 94, method: 6, filter: responsive ? "Catrom" : "Lanczos" },
        } as const;
        const originalDraft = { schema: "tfsb.raster-derivative-recipe", schemaVersion: 2, ...originalBase,
          output: { ...originalBase.output, chroma: "sharp-yuv" } };
        const originalRecipe = sharpChroma
          ? validateRasterDerivativeRecipe({ ...originalDraft, recipeDigest: computeRasterDerivativeRecipeDigest(originalDraft) })
          : createRasterDerivativeRecipe(originalBase);
        expect(canonicalRasterDerivativeRecipeJson(omitted.recipe)).toBe(canonicalRasterDerivativeRecipeJson(originalRecipe));
        const originalOutput = await renderRasterDerivative(png, originalRecipe);
        expect(Buffer.from(originalOutput.bytes)).toEqual(buffers[0]);
        expect(JSON.stringify(omitted.receipt)).toBe(JSON.stringify(verifyRasterDerivativeOutput(originalOutput, originalRecipe)));
      }
    }, 60_000);
  }

  for (const [viewBoxSize, outputWidth, rasterWidth, rasterHeight] of [
    [false, 48, 48, 32],
    [true, 36, 24, 16],
  ] as const) {
    it(`allows filter selection at artboard width or above the viewBox raster (${viewBoxSize} ${outputWidth})`, async ({ skip }) => {
      const raster = await loadRasterCapability();
      const encoder = await probeMagickDerivativeCapability();
      if (!raster.available || !encoder.available) { skip("Qualified rasterizer and ImageMagick required."); return; }
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify({
        ...sampleValidScene,
        artboard: { width: 48, height: 32, viewBox: [0, 0, 24, 16] },
        elements: [{ ...sampleValidScene.elements[0], x: 1, y: 1, width: 11, height: 15 }],
      }));
      const compiled = capture();
      expect(await runSceneCli(["compile", "scene.json", "--output", "source.svg", "--json"], dir, compiled.io)).toBe(0);
      const { svgDigest } = JSON.parse(compiled.stdout()).data.receipt;
      const results: SceneWebpJsonData[] = [];
      for (const filter of ["Lanczos", "Catrom"]) {
        const run = capture();
        expect(await runSceneCli(["export-webp", "source.svg", "--expect-svg-digest", svgDigest,
          "--output", `${filter}.webp`, "--output-width", String(outputWidth), "--resize-filter", filter,
          ...(viewBoxSize ? ["--viewbox-size"] : []), "--json"], dir, run.io)).toBe(0);
        const data = JSON.parse(run.stdout()).data as SceneWebpJsonData;
        expect(data).toMatchObject({
          rasterWidth, rasterHeight,
          recipe: { schemaVersion: 1, output: { filter, width: outputWidth, height: outputWidth * 2 / 3, quality: 94 } },
          receipt: { outputSha256: computeSha256(await readFile(join(dir, `${filter}.webp`))) },
        });
        results.push(data);
      }
      expect(results[0]!.pngDigest).toBe(results[1]!.pngDigest);
      expect(results[0]!.recipe.recipeDigest).not.toBe(results[1]!.recipe.recipeDigest);
    }, 60_000);
  }

  it.each([
    ["rasterize", "--output-width", "512"],
    ["export-webp", "--output-width", "0"],
    ["export-webp", "--output-width", "12.5"],
    ["export-webp", "--output-width", "9007199254740992"],
    ["export-webp", "--output-width", "512", "--output-width", "256"],
  ])("refuses invalid or misplaced WebP width (%s %s)", async (action, ...options) => {
    const run = capture();
    expect(await runSceneCli([
      action, "missing.svg", "--expect-svg-digest", "sha256:" + "0".repeat(64),
      "--output", "output.webp", ...options, "--json",
    ], "/tmp", run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ diagnostics: [{ code: "USAGE_ERROR" }] });
  });

  it("accepts one sharp-chroma flag for export and refuses it elsewhere or repeated", async () => {
    const dir = await makeTestDir();
    for (const [action, options, rejected] of [
      ["export-webp", ["--sharp-chroma"], false],
      ["export-webp", ["--sharp-chroma", "--sharp-chroma"], true],
      ["rasterize", ["--sharp-chroma"], true],
    ] as const) {
      const cap = capture();
      const exit = await runSceneCli([action, "missing.svg", "--expect-svg-digest", "sha256:" + "0".repeat(64),
        "--output", "output.webp", ...options, "--json"], dir, cap.io);
      expect(exit).toBe(1);
      const diagnostics = JSON.parse(cap.stdout()).diagnostics;
      expect(diagnostics.some((entry: { code: string }) => entry.code === "USAGE_ERROR")).toBe(rejected);
    }
  });

  it.each([
    ["rasterize", "--output-width", "512"],
    ["export-webp", "--output-width", "0"],
    ["export-webp", "--output-width", "12.5"],
    ["export-webp", "--output-width", "9007199254740992"],
    ["export-webp", "--output-width", "512", "--output-width", "256"],
  ])("refuses invalid or misplaced WebP width (%s %s)", async (action, ...options) => {
    const run = capture();
    expect(await runSceneCli([
      action, "missing.svg", "--expect-svg-digest", "sha256:" + "0".repeat(64),
      "--output", "output.webp", ...options, "--json",
    ], "/tmp", run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ diagnostics: [{ code: "USAGE_ERROR" }] });
  });

  it.each([
    ["rasterize", "--quality", "94"],
    ["export-webp", "--quality"],
    ["export-webp", "--quality", "-1"],
    ["export-webp", "--quality", "101"],
    ["export-webp", "--quality", "94.5"],
    ["export-webp", "--quality", "9e1"],
    ["export-webp", "--quality", "0", "--quality", "94"],
  ])("refuses invalid or misplaced WebP quality (%s %s)", async (action, ...options) => {
    const run = capture();
    expect(await runSceneCli([
      action, "missing.svg", "--expect-svg-digest", "sha256:" + "0".repeat(64),
      "--output", "output.webp", ...options, "--json",
    ], "/tmp", run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ diagnostics: [{ code: "USAGE_ERROR" }] });
  });

  it("refuses WebP widths that enlarge the artboard or require a fractional height", async () => {
    const dir = await makeTestDir();
    await writeFile(join(dir, "scene.json"), JSON.stringify(sampleValidScene));
    const compile = capture();
    expect(await runSceneCli(["compile", "scene.json", "--output", "source.svg", "--json"], dir, compile.io)).toBe(0);
    const { svgDigest } = JSON.parse(compile.stdout()).data.receipt;
    for (const width of ["701", "1442"]) {
      const run = capture();
      expect(await runSceneCli([
        "export-webp", "source.svg", "--expect-svg-digest", svgDigest, "--output-width", width,
        "--output", "output.webp", "--json",
      ], dir, run.io)).toBe(1);
      expect(JSON.parse(run.stdout())).toMatchObject({ data: null, diagnostics: [{ code: "SCENE_WEBP_SIZE_INVALID" }] });
      await expect(access(join(dir, "output.webp"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("requires an exact reviewed SVG digest before exporting WebP", async () => {
    const dir = await makeTestDir();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><path d="M 0 0 L 4 4" /></svg>';
    await writeFile(join(dir, "source.svg"), svg);
    const args = ["export-webp", "source.svg", "--output", "output.webp", "--json"];
    for (const [extra, code] of [
      [[], "USAGE_ERROR"],
      [["--expect-svg-digest", "sha256:" + "0".repeat(64)], "SCENE_RASTER_SVG_DIGEST_MISMATCH"],
      [["--expect-svg-digest", "sha256:" + createHash("sha256").update(svg).digest("hex")], "SCENE_RASTER_SVG_REJECTED"],
    ] as const) {
      const run = capture();
      expect(await runSceneCli([...args, ...extra], dir, run.io)).toBe(1);
      expect(JSON.parse(run.stdout())).toMatchObject({ data: null, diagnostics: [{ code }] });
      await expect(access(join(dir, "output.webp"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("recognizes reviewed compact SVG while refusing mixed path spelling", async () => {
    const dir = await makeTestDir();
    await writeFile(join(dir, "scene.json"), JSON.stringify({
      ...sampleValidScene,
      artboard: { width: 48, height: 24, viewBox: [0, 0, 48, 48] },
      elements: [
        { id: "first", type: "path", d: "M 0 0 H 20 V 20 H 0 Z" },
        { id: "second", type: "path", d: "M 2 2 L 10 6" },
      ],
    }));
    const compile = capture();
    expect(await runSceneCli([
      "compile", "scene.json", "--compact-paths", "--output", "compact.svg", "--json",
    ], dir, compile.io)).toBe(0);
    const { svgDigest } = JSON.parse(compile.stdout()).data.receipt;
    const inspected = capture();
    expect(await runSceneCli(["inspect", "scene.json", "--compact-paths", "--json"], dir, inspected.io)).toBe(0);
    const compact = JSON.parse(inspected.stdout()).data;
    expect(compact.receipt.svgDigest).toBe(svgDigest);
    expect(compact.svgBytes).toBe((await readFile(join(dir, "compact.svg"))).byteLength);

    const standard = capture();
    expect(await runSceneCli(["inspect", "scene.json", "--json"], dir, standard.io)).toBe(0);
    const defaultInspection = JSON.parse(standard.stdout()).data;
    expect(defaultInspection.inputSceneDigest).toBe(compact.inputSceneDigest);
    expect(defaultInspection.receipt.svgDigest).not.toBe(svgDigest);
    expect(defaultInspection.svgBytes).toBeGreaterThan(compact.svgBytes);

    const reviewed = ["--svg-source", "--expect-svg-digest", svgDigest, "--json"];
    const reopened = capture();
    expect(await runSceneCli([
      "import-svg", "compact.svg", ...reviewed, "--output", "editable.json",
    ], dir, reopened.io)).toBe(0);
    const svg = await readFile(join(dir, "compact.svg"), "utf8");
    expect(svg).toContain('d="M0');
    const restored = capture();
    expect(await runSceneCli([
      "compile", "editable.json", "--compact-paths", "--output", "restored.svg",
    ], dir, restored.io)).toBe(0);
    expect(await readFile(join(dir, "restored.svg"), "utf8")).toBe(svg);

    // These deliberate size refusals occur after reviewed SVG validation
    // and before looking up the optional rasterizer and WebP encoder.
    const raster = capture();
    expect(await runSceneCli([
      "rasterize", "compact.svg", ...reviewed, "--viewbox-size", "--output", "unwritten.png",
    ], dir, raster.io)).toBe(1);
    expect(JSON.parse(raster.stdout()).diagnostics[0].code).toBe("SCENE_RASTER_SIZE_INVALID");
    const webp = capture();
    expect(await runSceneCli([
      "export-webp", "compact.svg", "--expect-svg-digest", svgDigest,
      "--output-width", "49", "--output", "unwritten.webp", "--json",
    ], dir, webp.io)).toBe(1);
    expect(JSON.parse(webp.stdout()).diagnostics[0].code).toBe("SCENE_WEBP_SIZE_INVALID");

    const mixed = svg.replace('d="M0', 'd="M 0');
    await writeFile(join(dir, "mixed.svg"), mixed);
    const refused = capture();
    expect(await runSceneCli([
      "import-svg", "mixed.svg", "--svg-source", "--expect-svg-digest",
      "sha256:" + createHash("sha256").update(mixed).digest("hex"), "--output", "mixed.json", "--json",
    ], dir, refused.io)).toBe(1);
    expect(JSON.parse(refused.stdout()).diagnostics[0].code).toBe("SVG_NOT_CANONICAL_COMPILER_OUTPUT");
    await expect(access(join(dir, "mixed.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  describe("path revisions", () => {
    const source = {
      ...sampleValidScene,
      elements: [{
        id: "face", type: "group", children: [
          { id: "mouth", type: "path", d: "M 4 5 L 9 5", presentation: { stroke: { type: "solid", color: "#4A90E2" } } },
          { id: "brow", type: "path", d: "M 7 3 L 9 3" },
        ],
      }, ...sampleValidScene.elements, {
        id: "ornament", type: "use", href: "#badge", width: 10, height: 10,
      }],
      definitions: {
        symbols: [{ type: "symbol", id: "badge", viewBox: [0, 0, 10, 10],
          elements: [{ id: "badge-detail", type: "path", d: "M 1 2 L 3 4" }] }],
      },
    };

    it("revises editable paths, preserves the source, and produces deterministic compilable JSON", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      const edits = JSON.stringify([
        { id: "mouth", d: "M 4 5 Q 6 7 9 5" },
        { id: "badge-detail", d: "M 2 1 L 4 3" },
      ]);
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), edits);
      const args = ["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revise.json", "--json"];
      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "revise.json"))).rejects.toThrow();
      const actual = capture();
      expect(await runCli(args, dir, actual.io)).toBe(0);
      const revised = await readFile(join(dir, "revise.json"), "utf8");
      const digest = createHash("sha256").update(revised).digest("hex");
      expect(JSON.parse(preview.stdout()).data).toMatchObject({ action: "revise", written: false, dryRun: true, outputSha256: digest });
      expect(JSON.parse(actual.stdout()).data).toMatchObject({ action: "revise", written: true, dryRun: false, outputSha256: digest });
      expect(JSON.parse(revised)).toMatchObject({
        elements: [{ id: "face", children: [
          { id: "mouth", d: "M 4 5 Q 6 7 9 5", presentation: { stroke: { color: "#4A90E2" } } },
          { id: "brow", d: "M 7 3 L 9 3" },
        ] }, { id: "rect-1" }, { id: "ornament" }],
        definitions: { symbols: [{ elements: [{ id: "badge-detail", d: "M 2 1 L 4 3" }] }] },
      });
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
      expect(await runCli(args, dir, capture().io)).toBe(1);
      expect(await readFile(join(dir, "revise.json"), "utf8")).toBe(revised);
      expect(await runCli(["scene", "compile", "revise.json", "--output", "revise.svg"], dir, capture().io)).toBe(0);
      expect(await readFile(join(dir, "revise.svg"), "utf8")).toContain('d="M 4 5 Q 6 7 9 5"');
    });

    const compoundPath = {
      id: "detail",
      type: "path",
      d: "M 30 0 h 10 v 10 h -10 Z m -25 0 h 10 v 10 h -10",
      presentation: { fill: { type: "solid", color: "#4A90E2" }, fillRule: "evenodd" },
    };
    const compoundScene = { ...sampleValidScene, elements: [compoundPath, ...sampleValidScene.elements] };
    const splitPath = { id: "detail", newId: "detail-left", cutX: 20 };

    it("partitions disconnected contours in paint order through the reviewed revision command", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(compoundScene);
      const digest = `sha256:${createHash("sha256").update(original).digest("hex")}`;
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath }));
      const args = ["scene", "revise", "scene.json", "--edits", "edits.json", "--expect-scene-digest", digest,
        "--output", "revised.json", "--json"];

      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const applied = capture();
      expect(await runCli(args, dir, applied.io)).toBe(0);
      expect(JSON.parse(applied.stdout()).data.outputSha256).toBe(JSON.parse(preview.stdout()).data.outputSha256);
      const revised = JSON.parse(await readFile(join(dir, "revised.json"), "utf8"));
      expect(revised.elements).toMatchObject([
        { ...compoundPath, d: "M 30 0 h 10 v 10 h -10 Z" },
        { ...compoundPath, id: "detail-left", d: "M 5 0 h 10 v 10 h -10" },
        ...sampleValidScene.elements,
      ]);
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
      expect(await runCli(["scene", "compile", "revised.json", "--illustration-source",
        "--output", "revised.svg"], dir, capture().io)).toBe(0);
    });

    it.each([false, true])("reopens one paint operation as two editable IDs with compact formatting %s", async (compact) => {
      const dir = await makeTestDir();
      const run = (args: string[]) => runCli(["scene", ...args], dir, capture().io);
      const compactFlags = compact ? ["--compact-paths"] : [];
      await writeFile(join(dir, "input.json"), JSON.stringify(compoundScene));
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath }));
      expect(await run(["revise", "input.json", "--edits", "edits.json", "--output", "split.json"])).toBe(0);
      expect(await run(["compile", "split.json", "--illustration-source", ...compactFlags, "--output", "paired.svg"])).toBe(0);
      const svg = await readFile(join(dir, "paired.svg"), "utf8");
      expect(svg).toContain('data-tfsb-contour-parts="1:detail:detail-left:1:1:x:20"');
      expect(svg).not.toContain('id="detail-left"');
      const digest = computeSha256(Buffer.from(svg));
      const reviewedArgs = ["import-svg", "paired.svg", "--svg-source", "--expect-svg-digest", digest];
      expect(await run([...reviewedArgs, "--output", "reopened.json"])).toBe(0);
      const reopened = JSON.parse(await readFile(join(dir, "reopened.json"), "utf8"));
      expect(reopened.elements.slice(0, 2)).toMatchObject([
        { id: "detail", contourPair: { id: "detail-left", axis: "x", cut: 20 } },
        { id: "detail-left" },
      ]);
      expect(await run(["compile", "reopened.json", "--illustration-source", ...compactFlags, "--output", "roundtrip.svg"])).toBe(0);
      expect(await readFile(join(dir, "roundtrip.svg"), "utf8")).toBe(svg);

      for (const id of ["detail", "detail-left"]) {
        const recolor = `recolor-${id}`;
        await writeFile(join(dir, `${recolor}.edits`), JSON.stringify({ recolorPath: { id, color: "#FF006A" } }));
        const recolorStatus = capture();
        const recolorCode = await runCli(["scene", "revise", "reopened.json", "--edits", `${recolor}.edits`, "--output", `${recolor}.json`, "--json"], dir, recolorStatus.io);
        expect(recolorCode, recolorStatus.stdout()).toBe(0);
        expect(await run(["compile", `${recolor}.json`, "--illustration-source", ...compactFlags, "--output", `${recolor}.svg`])).toBe(0);
        const edited = await readFile(join(dir, `${recolor}.svg`), "utf8");
        expect(edited).not.toContain("data-tfsb-contour-parts");
        expect(edited).toMatch(new RegExp(`<path id="${id}"[^>]*fill="#FF006A"`));
        const other = id === "detail" ? "detail-left" : "detail";
        expect(edited).toMatch(new RegExp(`<path id="${other}"[^>]*fill="#4A90E2"`));
      }
      await writeFile(join(dir, "again.edits"), JSON.stringify({ splitPath: { ...splitPath, id: "detail-left", newId: "third" } }));
      expect(await run(["revise", "reopened.json", "--edits", "again.edits", "--output", "third.json"])).toBe(1);
      await expect(access(join(dir, "third.json"))).rejects.toMatchObject({ code: "ENOENT" });

      if (compact) {
        const pairPath = svg.match(/<path id="detail"[^>]*\/>/u)?.[0];
        expect(pairPath).toBeDefined();
        for (const body of [pairPath!, `<g id="symbol-group">${pairPath}</g>`]) {
          const symbolSvg = svg.replace(pairPath!, "").replace("</svg>",
            `<defs><symbol id="pair-symbol" viewBox="0 0 50 50">${body}</symbol></defs></svg>`);
          const imported = capture();
          await writeFile(join(dir, "symbol.svg"), symbolSvg);
          expect(await runCli(["scene", "import-svg", "symbol.svg", "--svg-source", "--expect-svg-digest",
            computeSha256(Buffer.from(symbolSvg)), "--output", "unsupported-symbol.json", "--json"], dir, imported.io)).toBe(1);
          expect(JSON.parse(imported.stdout()).data.reasonCodes).toContain("UNSUPPORTED_CONTOUR_PAIR");
          await expect(access(join(dir, "unsupported-symbol.json"))).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await run(["import-svg", "paired.svg", "--output", "unreviewed.json"])).toBe(1);
        const forbidden = [
          svg.replace("detail-left:1:1:", "detail:1:1:"),
          svg.replace("detail-left:1:1:", "rect-1:1:1:"),
          svg.replace("detail-left:1:1:", "detail-left:1:2:"),
          svg.replace('data-tfsb-contour-parts=', 'transform="translate(1 0)" data-tfsb-contour-parts='),
          svg.replace('data-tfsb-contour-parts=', 'stroke="#000000" data-tfsb-contour-parts='),
          svg.replace('data-tfsb-contour-parts=', 'data-unknown="ignored" data-tfsb-contour-parts='),
          svg.replace("</svg>", "<style>path:only-child { fill: blue }</style></svg>"),
        ];
        for (const [index, changed] of forbidden.entries()) {
          expect(changed).not.toBe(svg);
          const file = `unsupported-${index}.svg`;
          await writeFile(join(dir, file), changed);
          expect(await run(["import-svg", file, "--svg-source", "--expect-svg-digest", computeSha256(Buffer.from(changed)),
            "--output", "unsupported.json"])).toBe(1);
          await expect(access(join(dir, "unsupported.json"))).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    });

    it("requires each compound host to own its alias in a document with multiple pairs", async () => {
      const dir = await makeTestDir();
      const run = (args: string[]) => runCli(["scene", ...args], dir, capture().io);
      const other = { ...compoundPath, id: "other" };
      const scene = { ...compoundScene, elements: [compoundPath, other] };
      await writeFile(join(dir, "input.json"), JSON.stringify(scene));
      await writeFile(join(dir, "first-edits.json"), JSON.stringify({ splitPath }));
      await writeFile(join(dir, "second-edits.json"), JSON.stringify({ splitPath: { ...splitPath,
        id: "other", newId: "other-left" } }));
      expect(await run(["revise", "input.json", "--edits", "first-edits.json", "--output", "first.json"])).toBe(0);
      expect(await run(["revise", "first.json", "--edits", "second-edits.json", "--output", "both.json"])).toBe(0);
      expect(await run(["compile", "both.json", "--illustration-source", "--compact-paths", "--output", "both.svg"])).toBe(0);
      const svg = await readFile(join(dir, "both.svg"), "utf8");
      expect(svg.match(/data-tfsb-contour-parts=/g)).toHaveLength(2);
      expect(await run(["import-svg", "both.svg", "--svg-source", "--expect-svg-digest", computeSha256(Buffer.from(svg)),
        "--output", "both-reopened.json"])).toBe(0);
      const reopened = JSON.parse(await readFile(join(dir, "both-reopened.json"), "utf8"));
      expect(reopened.elements.map((element: { id: string }) => element.id))
        .toEqual(["detail", "detail-left", "other", "other-left"]);
      const collision = svg.replace(":other-left:", ":detail-left:");
      await writeFile(join(dir, "collision.svg"), collision);
      expect(await run(["import-svg", "collision.svg", "--svg-source", "--expect-svg-digest", computeSha256(Buffer.from(collision)),
        "--output", "collision.json"])).toBe(1);
      await expect(access(join(dir, "collision.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    const stackedPath = { ...compoundPath, d: "M 30 30 h 10 v 10 h -10 Z m 0 -25 h 10 v 10 h -10" };
    const horizontalSplit = { id: "detail", newId: "detail-above", cutY: 20 };

    it("splits a stack of contours by Y without moving its paths or changing paint", async () => {
      const dir = await makeTestDir();
      const scene = { ...compoundScene, elements: [stackedPath, ...sampleValidScene.elements] };
      const original = JSON.stringify(scene);
      const digest = "sha256:" + createHash("sha256").update(original).digest("hex");
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath: horizontalSplit }));
      const args = ["scene", "revise", "scene.json", "--edits", "edits.json", "--expect-scene-digest", digest,
        "--output", "revised.json", "--json"];

      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const actual = capture();
      expect(await runCli(args, dir, actual.io)).toBe(0);
      expect(JSON.parse(actual.stdout()).data.outputSha256).toBe(JSON.parse(preview.stdout()).data.outputSha256);
      const revised = JSON.parse(await readFile(join(dir, "revised.json"), "utf8"));
      expect(revised.elements).toMatchObject([
        { ...stackedPath, d: "M 30 30 h 10 v 10 h -10 Z" },
        { ...stackedPath, id: "detail-above", d: "M 30 5 h 10 v 10 h -10" },
        ...sampleValidScene.elements,
      ]);
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
      expect(await runCli(["scene", "compile", "revised.json", "--illustration-source",
        "--output", "revised.svg"], dir, capture().io)).toBe(0);
    });

    const badHorizontalGeometry = "The horizontal cut must separate integer contour bounds with clearance on both sides.";
    const badAxis = "Provide splitPath with distinct local IDs and exactly one integer cutX or cutY.";
    it.each([
      [{ ...horizontalSplit, cutY: 33 }, badHorizontalGeometry],
      [{ ...horizontalSplit, cutY: 30 }, badHorizontalGeometry],
      [{ ...horizontalSplit, cutY: -1 }, badHorizontalGeometry],
      [{ ...horizontalSplit, cutY: 20.5 }, badAxis],
      [{ ...horizontalSplit, cutX: 20 }, badAxis],
      [{ id: "detail", newId: "detail-above" }, badAxis],
    ])("refuses a horizontal cut with invalid geometry or an ambiguous axis %#", async (splitPath, message) => {
      const dir = await makeTestDir();
      const original = JSON.stringify({ ...compoundScene, elements: [stackedPath, ...sampleValidScene.elements] });
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath }));
      const result = capture();
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json",
        "--output", "revised.json", "--json"], dir, result.io)).toBe(1);
      expect(JSON.parse(result.stdout()).diagnostics[0]).toMatchObject({ code: "SCENE_INVALID_PATH_EDITS", message });
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([
      { splitPath: { ...splitPath, cutX: 10 } },
      { splitPath: { ...splitPath, cutX: 15 } },
      { splitPath: { ...splitPath, newId: "rect-1" } },
      { splitPath: { ...splitPath, cutX: 20.5 } },
      { splitPath, removeGroup: "face" },
    ])("refuses ambiguous or invalid contour edits without writing a target %#", async (edits) => {
      const dir = await makeTestDir();
      const original = JSON.stringify(compoundScene);
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify(edits));
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json",
        "--output", "revised.json"], dir, capture().io)).toBe(1);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([
      { d: "M 30 0 T 40 10 Z M 5 0 H 15 V 10 H 5 Z" },
      { d: "M 30 0 A 5 5 0 0 1 40 10 Z M 5 0 H 15 V 10 H 5 Z" },
      { d: "M 30 0 Q 32.5 2 40 10 Z M 5 0 H 15 V 10 H 5 Z" },
      { presentation: { ...compoundPath.presentation, fillOpacity: 0.5 } },
      { presentation: { ...compoundPath.presentation, stroke: { type: "solid", color: "#223344" } } },
    ])("refuses contour geometries or paint outside the same-fill split contract %#", async (override) => {
      const dir = await makeTestDir();
      const original = JSON.stringify({
        ...compoundScene, elements: [{ ...compoundPath, ...override }, ...sampleValidScene.elements],
      });
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath }));
      const cap = capture();
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json",
        "--output", "revised.json", "--json"], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("binds the edit to the exact reviewed input bytes in dry-run and write mode", async () => {
      const dir = await makeTestDir();
      const scenePath = join(dir, "scene.json");
      const outputPath = join(dir, "revised.json");
      const original = JSON.stringify(source, null, 2);
      await writeFile(scenePath, original);
      await writeFile(join(dir, "edits.json"), JSON.stringify([{ id: "mouth", d: "M 4 5 L 9 5" }]));

      const inspected = capture();
      expect(await runCli(["scene", "inspect", scenePath, "--json"], dir, inspected.io)).toBe(0);
      const { inputSceneDigest: digest, receipt } = JSON.parse(inspected.stdout()).data;
      expect(digest).toBe("sha256:" + createHash("sha256").update(original).digest("hex"));
      expect(digest).not.toBe(receipt.sourceDigest);
      const args = ["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revised.json",
        "--expect-scene-digest", digest, "--json"];

      const planned = capture();
      expect(await runCli([...args, "--dry-run"], dir, planned.io)).toBe(0);
      expect(await readdir(dir)).not.toContain("revised.json");

      // This remains a valid, semantically identical scene with a different byte identity.
      await writeFile(scenePath, original + "\n");
      for (const flags of [[], ["--dry-run"]]) {
        const rejected = capture();
        expect(await runCli([...args, ...flags], dir, rejected.io)).toBe(1);
        expect(JSON.parse(rejected.stdout())).toMatchObject({
          data: null,
          diagnostics: [{ code: "SCENE_REVISION_DIGEST_MISMATCH" }],
        });
        expect(await readdir(dir)).not.toContain("revised.json");
      }

      await writeFile(scenePath, original);
      const revised = capture();
      expect(await runCli(args, dir, revised.io)).toBe(0);
      const output = await open(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        expect((await output.stat()).isFile()).toBe(true);
        const outputDigest = createHash("sha256").update(await output.readFile()).digest("hex");
        expect(JSON.parse(planned.stdout()).data.outputSha256).toBe(outputDigest);
        expect(JSON.parse(revised.stdout()).data.outputSha256).toBe(outputDigest);
      } finally {
        await output.close();
      }
      expect(await readFile(scenePath, "utf8")).toBe(original);
    });

    it("rejects malformed, repeated, and misplaced scene digest options", async () => {
      const digest = "sha256:" + "a".repeat(64);
      for (const args of [
        ["revise", "--expect-scene-digest"],
        ["revise", "--expect-scene-digest", digest + "\n"],
        ["revise", "--expect-scene-digest", digest.toUpperCase()],
        ["revise", "--expect-scene-digest", digest, "--expect-scene-digest", digest],
        ["compile", "--expect-scene-digest", digest],
      ]) {
        const result = capture();
        expect(await runCli(["scene", ...args, "--json"], process.cwd(), result.io)).toBe(1);
        expect(JSON.parse(result.stdout()).diagnostics).toEqual([
          expect.objectContaining({ code: "USAGE_ERROR", message: expect.stringContaining("--expect-scene-digest") }),
        ]);
      }
    });

    const appendGroup = {
      type: "group", id: "tablet",
      children: [{ type: "path", id: "tablet-screen", d: "M 2 3 H 7 V 8 H 2 Z" }],
    };

    it("appends a named foreground group whose paths can be revised", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "append.json"), JSON.stringify({ appendGroup }));
      const args = ["scene", "revise", "scene.json", "--edits", "append.json", "--output", "added.json", "--json"];
      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "added.json"))).rejects.toThrow();
      const actual = capture();
      expect(await runCli(args, dir, actual.io)).toBe(0);
      expect(JSON.parse(preview.stdout()).data.outputSha256).toBe(JSON.parse(actual.stdout()).data.outputSha256);
      const added = JSON.parse(await readFile(join(dir, "added.json"), "utf8"));
      expect(added.elements.map(({ id }: { id: string }) => id)).toEqual(["face", "rect-1", "ornament", "tablet"]);
      expect(added.elements.at(-1)).toEqual(appendGroup);
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
      await writeFile(join(dir, "replace.json"), JSON.stringify([{ id: "tablet-screen", d: "M 2 3 H 8 V 8 H 2 Z" }]));
      expect(await runCli(["scene", "revise", "added.json", "--edits", "replace.json", "--output", "revised.json"], dir, capture().io)).toBe(0);
      const revised = JSON.parse(await readFile(join(dir, "revised.json"), "utf8"));
      expect(revised.elements.at(-1).children[0].d).toBe("M 2 3 H 8 V 8 H 2 Z");
    });

    it.each([
      { appendGroup, paths: [] },
      { appendGroup: { ...appendGroup, id: "face" } },
      { appendGroup: { ...appendGroup, id: undefined } },
      { appendGroup: { ...appendGroup, children: [] } },
      { appendGroup: appendGroup.children[0] },
      { appendGroup: { ...appendGroup, children: [{ ...appendGroup.children[0], id: "mouth" }] } },
      { appendGroup: { ...appendGroup, children: [{ ...appendGroup.children[0], d: "M 1" }] } },
    ])("refuses an invalid group append without writing a scene %#", async (edits) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      await writeFile(join(dir, "edits.json"), JSON.stringify(edits));
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revised.json"], dir, capture().io)).toBe(1);
      await expect(access(join(dir, "revised.json"))).rejects.toThrow();
    });

    it("replaces an existing top-level group without changing its layer position or other elements", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      const replaceGroup = {
        type: "group", id: "face",
        children: [{ type: "circle", id: "eye", cx: 3, cy: 4, r: 2 }],
      };
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ replaceGroup }));
      const args = ["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revised.json", "--json"];
      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const actual = capture();
      expect(await runCli(args, dir, actual.io)).toBe(0);
      expect(JSON.parse(preview.stdout()).data.outputSha256).toBe(JSON.parse(actual.stdout()).data.outputSha256);
      expect(JSON.parse(await readFile(join(dir, "revised.json"), "utf8"))).toEqual({
        ...source, elements: [replaceGroup, ...source.elements.slice(1)],
      });
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([
      { replaceGroup: appendGroup },
      { replaceGroup: { ...appendGroup, id: "rect-1" } },
      { replaceGroup: { ...appendGroup, id: "face", children: [] } },
      { replaceGroup: { ...appendGroup, id: "face", children: [{ ...appendGroup.children[0], id: "rect-1" }] } },
      { replaceGroup: { ...appendGroup, id: "face" }, appendGroup },
    ])("refuses an invalid group replacement without writing a scene %#", async (edits) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      await writeFile(join(dir, "edits.json"), JSON.stringify(edits));
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revised.json"], dir, capture().io)).toBe(1);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("revises a child group without sending or changing its enclosing group", async () => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      const parentGroupId = "face";
      const replacement = {
        ...appendGroup,
        children: [{ type: "circle", id: "tablet-highlight", cx: 5, cy: 6, r: 2 }],
      };
      const steps = [
        { appendGroup, parentGroupId },
        { replaceGroup: replacement, parentGroupId },
        { removeGroup: appendGroup.id, parentGroupId },
      ];
      const parent = source.elements[0];
      if (parent?.type !== "group" || !("children" in parent) || !parent.children) {
        throw new Error("Fixture requires a group with children");
      }
      const children = [
        [...parent.children, appendGroup],
        [...parent.children, replacement],
        parent.children,
      ];
      let input = "scene.json";
      for (const [index, edit] of steps.entries()) {
        await writeFile(join(dir, "child-edit.json"), JSON.stringify(edit));
        const output = `child-revised-${index}.json`;
        expect(await runCli(["scene", "revise", input, "--edits", "child-edit.json", "--output", output], dir, capture().io)).toBe(0);
        expect(JSON.parse(await readFile(join(dir, output), "utf8"))).toEqual({
          ...source,
          elements: [{ ...parent, children: children[index] }, ...source.elements.slice(1)],
        });
        input = output;
      }
    });

    it.each([
      { appendGroup, parentGroupId: "missing" },
      { appendGroup, parentGroupId: "rect-1" },
      { appendGroup, parentGroupId: false },
      { appendGroup, parentGroupId: "face", extra: true },
      { appendGroup: { ...appendGroup, id: "face" }, parentGroupId: "face" },
      { replaceGroup: appendGroup, parentGroupId: "face" },
      { removeGroup: "mouth", parentGroupId: "face" },
    ])("refuses invalid child group edits without writing a scene %#", async (edits) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      await writeFile(join(dir, "child-edit.json"), JSON.stringify(edits));
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "child-edit.json", "--output", "revised.json"], dir, capture().io)).toBe(1);
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("removes one named overlay and recovers the prior compiled SVG", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      const overlaid = JSON.stringify({ ...source, elements: [...source.elements, appendGroup] });
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "overlaid.json"), overlaid);
      await writeFile(join(dir, "remove.json"), JSON.stringify({ removeGroup: "tablet" }));
      const args = ["scene", "revise", "overlaid.json", "--edits", "remove.json", "--output", "restored.json", "--json"];
      const preview = capture();
      expect(await runCli([...args, "--dry-run"], dir, preview.io)).toBe(0);
      await expect(access(join(dir, "restored.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const actual = capture();
      expect(await runCli(args, dir, actual.io)).toBe(0);
      expect(JSON.parse(preview.stdout()).data.outputSha256).toBe(JSON.parse(actual.stdout()).data.outputSha256);
      expect(JSON.parse(await readFile(join(dir, "restored.json"), "utf8"))).toEqual(source);
      expect(await readFile(join(dir, "overlaid.json"), "utf8")).toBe(overlaid);
      for (const name of ["scene", "restored"]) {
        expect(await runCli(["scene", "compile", `${name}.json`, "--output", `${name}.svg`], dir, capture().io)).toBe(0);
      }
      expect((await readFile(join(dir, "restored.svg"))).equals(await readFile(join(dir, "scene.svg")))).toBe(true);
    });

    it.each([
      { removeGroup: "unknown" },
      { removeGroup: "rect-1" },
      { removeGroup: "mouth" },
      { removeGroup: 42 },
      { removeGroup: "face", appendGroup },
    ])("refuses an invalid group removal without writing a scene %#", async (edits) => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "edits.json"), JSON.stringify(edits));
      const output = capture();
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "revised.json", "--json"], dir, output.io)).toBe(1);
      expect(JSON.parse(output.stdout()).diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([
      [{ id: "missing", d: "M 0 0 L 1 1" }],
      [{ id: "rect-1", d: "M 0 0 L 1 1" }],
      [{ id: "mouth", d: "M 0 0 L 1 1", fill: "red" }],
      [{ id: "mouth", d: "M 0 0 L 1 1" }, { id: "mouth", d: "M 1 1 L 2 2" }],
      [{ id: "mouth", d: "M 0 0 L" }],
    ].map((edits) => [edits] as const))("refuses invalid edits without creating a revision", async (edits) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      await writeFile(join(dir, "edits.json"), JSON.stringify(edits));
      const cap = capture();
      expect(await runCli(["scene", "revise", "scene.json", "--edits", "edits.json", "--output", "bad.json", "--json"], dir, cap.io)).toBe(1);
      await expect(access(join(dir, "bad.json"))).rejects.toThrow();
    });
  });

  describe("palette overrides", () => {
    const source = {
      ...sampleValidScene,
      tokenBindings: { "blue-base": "#4a90e2", "iris-color": "token:blue-base" },
      elements: [{
        ...sampleValidScene.elements[0],
        presentation: { fill: { type: "token", name: "iris-color" } },
      }],
    };

    it("recolors referenced and aliased tokens without editing the scene", async () => {
      const dir = await makeTestDir();
      const original = JSON.stringify(source);
      await writeFile(join(dir, "scene.json"), original);
      await writeFile(join(dir, "palette.json"), JSON.stringify({ "blue-base": "#135C60" }));
      const cap = capture();
      expect(await runCli([
        "scene", "compile", "scene.json", "--palette", "palette.json",
        "--output", "themed.svg",
      ], dir, cap.io)).toBe(0);
      expect(await readFile(join(dir, "themed.svg"), "utf8")).toContain('fill="#135C60"');
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each(['{"iris-colour":"#135C60"}', '{"iris-color":"url(#other)"}', '{"iris-color":"#abc"}', "[]"])(
      "refuses an invalid palette and leaves the target absent (%s)",
      async (palette) => {
        const dir = await makeTestDir();
        await writeFile(join(dir, "scene.json"), JSON.stringify(source));
        await writeFile(join(dir, "palette.json"), palette);
        const cap = capture();
        expect(await runCli([
          "scene", "compile", "scene.json", "--palette", "palette.json",
          "--output", "refused.svg", "--json",
        ], dir, cap.io)).toBe(1);
        expect(cap.stdout()).toContain("SCENE_INVALID_PALETTE");
        await expect(access(join(dir, "refused.svg"))).rejects.toMatchObject({ code: "ENOENT" });
      },
    );

    it.each([
      { ...source, tokenBindings: { ...source.tokenBindings, "blue-base": "token:missing" } },
      { ...source, tokenBindings: { ...source.tokenBindings, "blue-base": "token:iris-color" } },
      sampleInvalidScene,
    ])("preserves source errors even when a palette could replace a broken binding", async (invalidScene) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(invalidScene));
      await writeFile(join(dir, "palette.json"), '{"blue-base":"#135C60"}');
      const base = capture();
      const themed = capture();
      const compile = ["scene", "compile", "scene.json", "--output", "refused.svg", "--json"];
      expect(await runCli(compile, dir, base.io)).toBe(1);
      expect(await runCli([...compile, "--palette", "palette.json"], dir, themed.io)).toBe(1);
      expect(JSON.parse(themed.stdout()).diagnostics).toEqual(JSON.parse(base.stdout()).diagnostics);
      await expect(access(join(dir, "refused.svg"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("binds the effective palette to the dry-run receipt without writing output", async () => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(source));
      await writeFile(join(dir, "palette.json"), '{"iris-color":"#135C60"}');
      const base = capture();
      const themed = capture();
      const compile = ["scene", "compile", "scene.json", "--output", "planned.svg", "--dry-run", "--json"];
      expect(await runCli(compile, dir, base.io)).toBe(0);
      expect(await runCli([...compile, "--palette", "palette.json"], dir, themed.io)).toBe(0);
      const { data } = JSON.parse(themed.stdout());
      const { receipt } = JSON.parse(base.stdout()).data;
      expect(data).toMatchObject({ dryRun: true, written: false });
      expect(data.receipt.tokenDigest).not.toBe(receipt.tokenDigest);
      expect(data.receipt.sourceDigest).not.toBe(receipt.sourceDigest);
      expect(data.receipt.svgDigest).not.toBe(receipt.svgDigest);
      await expect(access(join(dir, "planned.svg"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("validate", () => {
    it("validates a valid scene in human mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile], dir, cap.io);

      expect(exitCode).toBe(0);
      expect(cap.stdout()).toContain("valid scene illustration");
      expect(cap.stdout()).toContain("1 elements");
      expect(cap.stderr()).toBe("");
    });

    it("validates a valid scene in JSON mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile, "--json"], dir, cap.io);

      expect(exitCode).toBe(0);
      expect(cap.stderr()).toBe("");

      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneValidateJsonData>;
      expect(envelope.schemaVersion).toBe(1);
      expect(envelope.command).toBe("scene");
      expect(envelope.status).toBe("ok");
      expect(envelope.exitCode).toBe(0);
      expect(envelope.diagnostics).toEqual([]);
      expect(envelope.data).not.toBeNull();
      expect(envelope.data?.schema).toBe("tfsb.scene-result-v1");
      expect(envelope.data?.action).toBe("validate");
      expect(envelope.data?.valid).toBe(true);
      expect(envelope.data?.metrics).toBeDefined();
    });

    it("rejects an invalid scene in human mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "invalid.json");
      await writeFile(sceneFile, JSON.stringify(sampleInvalidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile], dir, cap.io);

      expect(exitCode).toBe(1);
      expect(cap.stderr()).toContain("SCENE_INVALID_NUMBER");
      expect(cap.stdout()).toBe("");
    });

    it("rejects an invalid scene in JSON mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "invalid.json");
      await writeFile(sceneFile, JSON.stringify(sampleInvalidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile, "--json"], dir, cap.io);

      expect(exitCode).toBe(1);
      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.command).toBe("scene");
      expect(envelope.status).toBe("error");
      expect(envelope.exitCode).toBe(1);
      expect(envelope.data).toBeNull();
      expect(envelope.diagnostics.length).toBeGreaterThan(0);
      expect(envelope.diagnostics[0]?.code).toBe("SCENE_INVALID_NUMBER");
    });

    it("rejects --force and unrelated flags", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      for (const flag of ["--force", "-f", "--dry-run", "--output", "--root", "--workspace"]) {
        const cap = capture();
        const exitCode = await runCli(["scene", "validate", sceneFile, flag], dir, cap.io);
        expect(exitCode).toBe(1);
        expect(cap.stderr()).toContain("USAGE_ERROR");
      }
    });

    it("rejects missing or multiple positional arguments", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const noArgs = capture();
      expect(await runCli(["scene", "validate"], dir, noArgs.io)).toBe(1);
      expect(noArgs.stderr()).toContain("USAGE_ERROR");

      const twoArgs = capture();
      expect(await runCli(["scene", "validate", sceneFile, sceneFile], dir, twoArgs.io)).toBe(1);
      expect(twoArgs.stderr()).toContain("USAGE_ERROR");
    });

    it("rejects repeated --json flag", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile, "--json", "--json"], dir, cap.io);
      expect(exitCode).toBe(1);
      const envelope = JSON.parse(cap.stdout());
      expect(envelope.status).toBe("error");
      expect(envelope.diagnostics[0]?.message).toContain("--json cannot be repeated");
    });
  });

  describe("inspect", () => {
    it("inspects a valid scene in human mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "inspect", sceneFile], dir, cap.io);

      expect(exitCode).toBe(0);
      expect(cap.stdout()).toContain("scene: illustration (tfsb.vector-scene-v1)");
      expect(cap.stdout()).toContain("source digest: sha256:");
      expect(cap.stdout()).toContain("input JSON digest: sha256:");
      expect(cap.stdout()).toContain("svg digest: sha256:");
      expect(cap.stdout()).toContain("artboard: 1440x720");
      expect(cap.stderr()).toBe("");
    });

    it("inspects a valid scene in JSON mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "inspect", sceneFile, "--json"], dir, cap.io);

      expect(exitCode).toBe(0);
      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.schemaVersion).toBe(1);
      expect(envelope.command).toBe("scene");
      expect(envelope.status).toBe("ok");
      expect(envelope.data?.schema).toBe("tfsb.scene-result-v1");
      expect(envelope.data?.action).toBe("inspect");
      if (envelope.data?.action !== "inspect") throw new Error("Expected inspect result");
      expect(envelope.data?.valid).toBe(true);
      expect(envelope.data?.receipt).toBeDefined();
      expect(envelope.data?.metrics).toBeDefined();
      expect(envelope.data).not.toHaveProperty("splitCandidates");
    });

    const ink = {
      type: "path", id: "ink", presentation: { fill: { type: "solid", color: "#161616" } },
    };

    it("offers strict gaps on both axes that the existing revision accepts", async () => {
      const dir = await makeTestDir();
      const d = "M 30 30 h 5 v 5 h -5 Z m -30 -30 h 10 v 10 h -10 Z M 5 5 H 18 V 18 H 5 Z";
      const original = JSON.stringify({ ...sampleValidScene, elements: [{ ...ink, d }] });
      await writeFile(join(dir, "scene.json"), original);
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, preview.io)).toBe(0);
      const { splitCandidates, inputSceneDigest } = JSON.parse(preview.stdout()).data;
      const gap = { available: 1, candidates: [{ coordinate: 24, range: [19, 29], beforeContours: 2, afterContours: 1 }] };
      expect(splitCandidates).toEqual({ pathId: "ink", vertical: gap, horizontal: gap });
      expect(await readdir(dir)).toEqual(["scene.json"]);

      for (const [direction, axis] of [["vertical", "cutX"], ["horizontal", "cutY"]] as const) {
        const { coordinate } = splitCandidates[direction].candidates[0];
        await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath: { id: "ink", newId: "new-ink", [axis]: coordinate } }));
        const edit = capture();
        expect(await runSceneCli(["revise", "scene.json", "--edits", "edits.json", "--expect-scene-digest",
          inputSceneDigest, "--output", "revised.json", "--dry-run", "--json"], dir, edit.io)).toBe(0);
        expect(JSON.parse(edit.stdout()).status).toBe("ok");
        await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it("separates whole curves and keeps implicit relative geometry and hole paint", async () => {
      const dir = await makeTestDir();
      const path = { ...ink, d: "M 70 19 q 14 -26 28 0 -14 25 -28 0 Z m -60 1 4 -4 4 0 C 30 2 44 39 10 20 m 15 0 Q 31 6 34 20 Z",
        presentation: { ...ink.presentation, fillRule: "evenodd" } };
      const original = JSON.stringify({ ...sampleValidScene, elements: [path] });
      await writeFile(join(dir, "scene.json"), original);
      const inspected = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, inspected.io)).toBe(0);
      const { splitCandidates, inputSceneDigest } = JSON.parse(inspected.stdout()).data;
      expect(splitCandidates.vertical.candidates).toEqual([
        { coordinate: 57, range: [45, 69], beforeContours: 2, afterContours: 1 },
      ]);
      await writeFile(join(dir, "edit.json"), JSON.stringify({
        splitPath: { id: "ink", newId: "ink-left", cutX: splitCandidates.vertical.candidates[0].coordinate },
      }));
      expect(await runSceneCli(["revise", "scene.json", "--edits", "edit.json", "--expect-scene-digest", inputSceneDigest,
        "--output", "split.json", "--json"], dir, capture().io)).toBe(0);
      const actual = JSON.parse(await readFile(join(dir, "split.json"), "utf8"));
      expect(actual.elements).toEqual([
        { ...path, d: "M 70 19 q 14 -26 28 0 q -14 25 -28 0 Z", contourPair: { id: "ink-left", axis: "x", cut: 57 } },
        { ...path, id: "ink-left", d: "M 10 20 l 4 -4 l 4 0 C 30 2 44 39 10 20 M 25 20 Q 31 6 34 20 Z" },
      ]);
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([false, true])("preserves paired paint after same-color edits on fitted operands with compact formatting %s", async (compact) => {
      const dir = await makeTestDir();
      const run = (args: string[]) => runCli(["scene", ...args], dir, capture().io);
      const formatting = compact ? ["--compact-paths"] : [];
      const paired = {
        ...sampleValidScene,
        elements: [
          { ...ink, d: "M70 19q14 -26 28 0q-14 25 -28 0Z", contourPair: { id: "ink-left", axis: "x", cut: 57 } },
          { ...ink, id: "ink-left", d: "M10 20L14 16L18 16Z" },
        ] as const,
      };
      const fittedPath = compactCanonicalPathOperands(paired.elements[0].d);
      expect(fittedPath).toContain("14-26");
      const fitted = {
        ...paired,
        elements: [{ ...paired.elements[0], d: fittedPath }, paired.elements[1]],
      };
      await writeFile(join(dir, "canonical.json"), JSON.stringify(paired));
      await writeFile(join(dir, "fitted.json"), JSON.stringify(fitted));
      expect(await run(["compile", "canonical.json", "--illustration-source", ...formatting, "--output", "canonical.svg"])).toBe(0);
      const expected = await readFile(join(dir, "canonical.svg"), "utf8");
      expect(expected).toContain('data-tfsb-contour-parts="1:ink:ink-left:1:1:x:57"');
      let previous = "fitted.json";
      for (const id of ["ink", "ink-left"]) {
        await writeFile(join(dir, "same-color.json"), JSON.stringify({ recolorPath: { id, color: "#161616" } }));
        const revised = `${id}.json`;
        expect(await run(["revise", previous, "--edits", "same-color.json", "--output", revised])).toBe(0);
        const svg = `${id}.svg`;
        expect(await run(["compile", revised, "--illustration-source", ...formatting, "--output", svg])).toBe(0);
        expect(await readFile(join(dir, svg), "utf8")).toBe(expected);
        previous = revised;
      }
    });

    it("refuses a cut through a curved control hull even when its endpoints clear it", async () => {
      const dir = await makeTestDir();
      const path = { ...ink, d: "M 3 4 Q 41 8 10 14 Z M 35 2 L 45 4 L 42 15 Z" };
      await writeFile(join(dir, "scene.json"), JSON.stringify({ ...sampleValidScene, elements: [path] }));
      const inspected = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, inspected.io)).toBe(0);
      expect(JSON.parse(inspected.stdout()).data.splitCandidates.vertical).toEqual({ available: 0, candidates: [] });
      await writeFile(join(dir, "edit.json"), JSON.stringify({ splitPath: { id: "ink", newId: "ink-left", cutX: 24 } }));
      const rejected = capture();
      expect(await runSceneCli(["revise", "scene.json", "--edits", "edit.json", "--output", "split.json", "--json"],
        dir, rejected.io)).toBe(1);
      expect(JSON.parse(rejected.stdout()).diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
      await expect(access(join(dir, "split.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each([0, 2])("splits ink inside its original opacity group with %i ancestors", async (depth) => {
      const dir = await makeTestDir();
      const path = { ...ink, d: "M 30 0 H 40 V 10 H 30 Z M 0 0 H 10 V 10 H 0 Z" };
      const marker = { ...ink, id: "marker", d: "M 15 0 H 16 V 1 H 15 Z" };
      const group = {
        type: "group", id: "ink-group", presentation: { opacity: 0.7 },
        children: [marker, path, { ...marker, id: "last" }],
      };
      const wrap = (body: unknown) => [Array.from({ length: depth }).reduce<unknown>((child, _, index) => ({
        type: "group", id: `ancestor-${index}`, presentation: { opacity: 0.8 },
        children: [{ ...marker, id: `sibling-${index}` }, child],
      }), body)];
      const original = JSON.stringify({ ...sampleValidScene, profile: "illustration", elements: wrap(group) });
      await writeFile(join(dir, "scene.json"), original);
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, preview.io)).toBe(0);
      const { splitCandidates, inputSceneDigest } = JSON.parse(preview.stdout()).data;
      expect(splitCandidates.vertical.candidates).toEqual([{ coordinate: 20, range: [11, 29], beforeContours: 1, afterContours: 1 }]);
      await writeFile(join(dir, "edits.json"), JSON.stringify({ splitPath: { id: "ink", newId: "ink-before", cutX: 20 } }));
      expect(await runSceneCli(["revise", "scene.json", "--edits", "edits.json", "--expect-scene-digest",
        inputSceneDigest, "--output", "revised.json", "--json"], dir, capture().io)).toBe(0);
      const edited = JSON.parse(await readFile(join(dir, "revised.json"), "utf8"));
      expect(edited.elements).toEqual(wrap({ ...group, children: [
        marker, { ...path, d: "M 30 0 H 40 V 10 H 30 Z", contourPair: { id: "ink-before", axis: "x", cut: 20 } },
        { ...path, id: "ink-before", d: "M 0 0 H 10 V 10 H 0 Z" }, { ...marker, id: "last" },
      ] }));
      const run = (args: string[]) => runCli(["scene", ...args], dir, capture().io);
      expect(await run(["compile", "revised.json", "--illustration-source", "--output", "paired.svg"])).toBe(0);
      const svg = await readFile(join(dir, "paired.svg"), "utf8");
      expect(svg).toContain('data-tfsb-contour-parts="1:ink:ink-before:1:1:x:20"');
      expect(await run(["import-svg", "paired.svg", "--svg-source", "--expect-svg-digest",
        computeSha256(Buffer.from(svg)), "--output", "reopened.json"])).toBe(0);
      const reopened = JSON.parse(await readFile(join(dir, "reopened.json"), "utf8"));
      const children = [
        { id: "marker" },
        { id: "ink", contourPair: { id: "ink-before", axis: "x", cut: 20 } },
        { id: "ink-before" },
        { id: "last" },
      ];
      let location = reopened.elements[0];
      for (let i = 0; i < depth; i += 1) {
        expect(location.presentation).toEqual({ opacity: 0.8 });
        location = location.children[1];
      }
      expect(location).toMatchObject({ id: "ink-group", presentation: { opacity: 0.7 }, children });
      expect(await run(["compile", "reopened.json", "--illustration-source", "--output", "roundtrip.svg"])).toBe(0);
      expect(await readFile(join(dir, "roundtrip.svg"), "utf8")).toBe(svg);
      expect(await readFile(join(dir, "scene.json"), "utf8")).toBe(original);
    });

    it.each([
      ["transformed", { transform: [{ type: "translate", x: 2 }] }],
      ["inherited paint", { presentation: { stroke: { type: "solid", color: "#334455" } } }],
      ["nested transform", { children: [{ type: "group", id: "nested",
        transform: [{ type: "translate", x: 2 }], children: [
        { ...ink, d: "M 30 0 H 40 V 10 H 30 Z M 0 0 H 10 V 10 H 0 Z" },
      ] }] }],
    ])("refuses %s group cuts in inspection and revision", async (_scope, options) => {
      const dir = await makeTestDir();
      const path = { ...ink, d: "M 30 0 H 40 V 10 H 30 Z M 0 0 H 10 V 10 H 0 Z" };
      const group = { type: "group", id: "outer", children: [path], ...options };
      await writeFile(join(dir, "scene.json"), JSON.stringify({
        ...sampleValidScene, profile: "illustration", elements: [group],
      }));
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, preview.io)).toBe(1);
      expect(JSON.parse(preview.stdout()).diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
      await writeFile(join(dir, "edits.json"), JSON.stringify({
        splitPath: { id: "ink", newId: "ink-before", cutX: 20 },
      }));
      const revised = capture();
      expect(await runSceneCli(["revise", "scene.json", "--edits", "edits.json", "--output", "revised.json",
        "--json"], dir, revised.io)).toBe(1);
      expect(JSON.parse(revised.stdout()).diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
      await expect(access(join(dir, "revised.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("keeps the widest gaps within the suggestion cap and reports the full count", async () => {
      const dir = await makeTestDir();
      const d = Array.from({ length: 20 }, (_, index) => `M ${index === 19 ? 83 : index * 3} 0 h 1 v 1 h -1 Z`).join(" ");
      await writeFile(join(dir, "scene.json"), JSON.stringify({ ...sampleValidScene, elements: [{ ...ink, d }] }));
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, preview.io)).toBe(0);
      const { vertical, horizontal } = JSON.parse(preview.stdout()).data.splitCandidates;
      expect(vertical.available).toBe(19);
      expect(vertical.candidates).toHaveLength(16);
      expect(vertical.candidates.slice(0, 2)).toEqual([
        { coordinate: 69, range: [56, 82], beforeContours: 19, afterContours: 1 },
        { coordinate: 2, range: [2, 2], beforeContours: 1, afterContours: 19 },
      ]);
      expect(horizontal).toEqual({ available: 0, candidates: [] });
    });

    it.each([false, true])("omits cuts that would overflow either expanded path (mirrored %s)", async (mirrored) => {
      const dir = await makeTestDir();
      const d = mirrored
        ? `M100 0${"h-1h1".repeat(5000)}Z M96 4${"h-1h1".repeat(5000)}Z M0 100h1v1h-1Z`
        : `M0 0${"h1h-1".repeat(5000)}Z M4 4${"h1h-1".repeat(5000)}Z M100 100h1v1h-1Z`;
      await writeFile(join(dir, "scene.json"), JSON.stringify({ ...sampleValidScene, elements: [{ ...ink, d }] }));
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", "ink", "--json"], dir, preview.io)).toBe(0);
      const { splitCandidates, inputSceneDigest } = JSON.parse(preview.stdout()).data;
      const usable = mirrored
        ? { coordinate: 97, range: [97, 98], beforeContours: 2, afterContours: 1 }
        : { coordinate: 2, range: [2, 3], beforeContours: 1, afterContours: 2 };
      expect(splitCandidates.vertical).toEqual({ available: 1, candidates: [usable] });
      const dryRun = async (cutX: number) => {
        await writeFile(join(dir, "edit.json"), JSON.stringify({ splitPath: { id: "ink", newId: "ink-left", cutX } }));
        return runSceneCli(["revise", "scene.json", "--edits", "edit.json", "--expect-scene-digest",
          inputSceneDigest, "--output", "split.json", "--dry-run", "--json"], dir, capture().io);
      };
      expect(await dryRun(mirrored ? 48 : 52)).not.toBe(0);
      expect(await dryRun(usable.coordinate)).toBe(0);
      await expect(access(join(dir, "split.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each([
      { d: "M 0 0 H 8 V 8 H 0 Z M 9 0 H 16 V 8 H 9 Z", id: "ink", status: "ok" },
      { d: "M 0 0 L 8.5 8 H 0 Z M 12 0 H 16 V 8 H 12 Z", id: "ink", status: "error" },
      { d: "M 0 0 H 8 V 8 H 0 Z M 12 0 H 16 V 8 H 12 Z", id: "missing", status: "error" },
    ])("handles adjacent or ineligible geometry for $id", async ({ d, id, status }) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify({ ...sampleValidScene, elements: [{ ...ink, d }] }));
      const preview = capture();
      expect(await runSceneCli(["inspect", "scene.json", "--split-candidates", id, "--json"], dir, preview.io))
        .toBe(status === "ok" ? 0 : 1);
      const result = JSON.parse(preview.stdout());
      expect(result.status).toBe(status);
      if (status === "ok") expect(result.data.splitCandidates.vertical.available).toBe(0);
      else expect(result.diagnostics[0].code).toBe("SCENE_INVALID_PATH_EDITS");
    });

    it("rejects --force and unrelated flags for inspect", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      for (const flag of ["--force", "-f", "--dry-run", "--output", "--root"]) {
        const cap = capture();
        const exitCode = await runCli(["scene", "inspect", sceneFile, flag], dir, cap.io);
        expect(exitCode).toBe(1);
        expect(cap.stderr()).toContain("USAGE_ERROR");
      }
    });
  });

  describe("compile", () => {
    it("requires --output option", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile], dir, cap.io);
      expect(exitCode).toBe(1);
      expect(cap.stderr()).toContain("--output <absent.svg>");
    });

    it("compiles and publishes an SVG output file in human mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "output.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile], dir, cap.io);

      expect(exitCode).toBe(0);
      expect(cap.stdout()).toContain(`Compiled scene: ${outputFile}`);
      expect(cap.stdout()).toContain("svg digest: sha256:");
      expect(cap.stderr()).toBe("");

      const content = await readFile(outputFile, "utf8");
      expect(content).toContain("<svg");
      expect(content).toContain("<rect");
      expect(content).toContain("fill=\"#4A90E2\"");
    });

    it("compiles and publishes an SVG output file in JSON mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "output-json.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--json"], dir, cap.io);

      expect(exitCode).toBe(0);
      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.schemaVersion).toBe(1);
      expect(envelope.command).toBe("scene");
      expect(envelope.status).toBe("ok");
      expect(envelope.data?.schema).toBe("tfsb.scene-result-v1");
      expect(envelope.data?.action).toBe("compile");
      if (envelope.data?.action !== "compile") throw new Error("Expected compile result");
      expect(envelope.data?.valid).toBe(true);
      expect(envelope.data?.output).toBe(outputFile);
      expect(envelope.data?.dryRun).toBe(false);
      expect(envelope.data?.written).toBe(true);
      expect(envelope.data?.receipt).toBeDefined();

      const exists = await access(outputFile).then(() => true).catch(() => false);
      expect(exists).toBe(true);
    });

    it("supports --dry-run without writing output in human mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "output-dry.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--dry-run"], dir, cap.io);

      expect(exitCode).toBe(0);
      expect(cap.stdout()).toContain("Compiled scene (dry-run):");
      expect(cap.stdout()).not.toContain("(0 B)");
      expect(cap.stdout()).toMatch(/Compiled scene \(dry-run\): .* \([1-9]\d* B\)/);
      expect(cap.stderr()).toBe("");

      const exists = await access(outputFile).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    });

    it("supports --dry-run in JSON mode", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "output-dry-json.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--dry-run", "--json"], dir, cap.io);

      expect(exitCode).toBe(0);
      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.status).toBe("ok");
      if (envelope.data?.action !== "compile") throw new Error("Expected compile result");
      expect(envelope.data?.dryRun).toBe(true);
      expect(envelope.data?.written).toBe(false);

      const exists = await access(outputFile).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    });

    it("rejects pre-existing output file (absent-only publisher)", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "exists.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));
      await writeFile(outputFile, "already here");

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--json"], dir, cap.io);

      expect(exitCode).toBe(1);
      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.status).toBe("error");
      expect(envelope.diagnostics[0]?.code).toBe("SCENE_PUBLISH_TARGET_EXISTS");
      expect(envelope.data).toBeNull();
    });

    it("rejects --force flag even when output exists", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "force.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--force", "--json"], dir, cap.io);

      expect(exitCode).toBe(1);
      const envelope = JSON.parse(cap.stdout());
      expect(envelope.diagnostics[0]?.code).toBe("USAGE_ERROR");
      expect(envelope.diagnostics[0]?.message).toContain("--force is not supported");
    });

    it("rejects unrelated legacy flags like --root, --workspace, --select", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "out.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      for (const flag of ["--root", "--workspace", "--select", "--companion", "--manifest"]) {
        const cap = capture();
        const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, flag, "--json"], dir, cap.io);
        expect(exitCode).toBe(1);
        const envelope = JSON.parse(cap.stdout());
        expect(envelope.diagnostics[0]?.code).toBe("USAGE_ERROR");
      }
    });

    it("rejects repeated flags (--output, --dry-run)", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const repOutput = capture();
      expect(await runCli(["scene", "compile", sceneFile, "--output", "a.svg", "--output", "b.svg"], dir, repOutput.io)).toBe(1);
      expect(repOutput.stderr()).toContain("--output cannot be repeated");

      const repDry = capture();
      expect(await runCli(["scene", "compile", sceneFile, "--output", "a.svg", "--dry-run", "--dry-run"], dir, repDry.io)).toBe(1);
      expect(repDry.stderr()).toContain("--dry-run cannot be repeated");
    });

    it("rejects --output missing value", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output"], dir, cap.io);
      expect(exitCode).toBe(1);
      expect(cap.stderr()).toContain("scene compile requires a valid output file path");
    });

    it("fails compilation of an invalid scene with JSON envelope", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "invalid.json");
      const outputFile = join(dir, "out.svg");
      await writeFile(sceneFile, JSON.stringify(sampleInvalidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--json"], dir, cap.io);
      expect(exitCode).toBe(1);

      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.status).toBe("error");
      expect(envelope.exitCode).toBe(1);
      expect(envelope.data).toBeNull();
      expect(envelope.diagnostics.length).toBeGreaterThan(0);
      expect(envelope.diagnostics[0]?.code).toBe("SCENE_INVALID_NUMBER");

      const exists = await access(outputFile).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    });

    it("rejects dryRun if target already exists", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      const outputFile = join(dir, "already.svg");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));
      await writeFile(outputFile, "already here");

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", sceneFile, "--output", outputFile, "--dry-run", "--json"], dir, cap.io);
      expect(exitCode).toBe(1);

      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.status).toBe("error");
      expect(envelope.diagnostics[0]?.code).toBe("SCENE_PUBLISH_TARGET_EXISTS");
    });

    it("redacts raw paths from diagnostics", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "bad-unknown.json");
      const sceneWithUnknown = {
        ...sampleValidScene,
        unauthorizedKey: "leak-test",
      };
      await writeFile(sceneFile, JSON.stringify(sceneWithUnknown, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "validate", sceneFile, "--json"], dir, cap.io);
      expect(exitCode).toBe(1);

      const envelope = JSON.parse(cap.stdout()) as JsonResultEnvelope<"scene", SceneJsonData>;
      expect(envelope.status).toBe("error");
      expect(envelope.diagnostics[0]?.code).toBe("SCENE_UNKNOWN_PROPERTY");
      // Path redaction: message must not contain absolute dir path
      for (const diag of envelope.diagnostics) {
        expect(diag.message).not.toContain(dir);
      }
    });

    it("works with relative output paths", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runCli(["scene", "compile", "scene.json", "--output", "rel-out.svg"], dir, cap.io);
      expect(exitCode).toBe(0);

      const exists = await access(join(dir, "rel-out.svg")).then(() => true).catch(() => false);
      expect(exists).toBe(true);
    });
  });

  describe("rasterize", () => {
    it("refuses a compact render when the expected digest names the spaced SVG", async () => {
      const dir = await makeTestDir();
      const input = { ...sampleValidScene, elements: [{
        type: "path", d: "M 0 0 H 20 V 20 H 0 Z",
      }] };
      await writeFile(join(dir, "scene.json"), JSON.stringify(input));
      const compiled = capture();
      expect(await runSceneCli(["compile", "scene.json", "--output", "scene.svg", "--json"], dir, compiled.io)).toBe(0);
      const { svgDigest } = JSON.parse(compiled.stdout()).data.receipt;
      const cap = capture();
      expect(await runSceneCli([
        "rasterize", "scene.json", "--output", "scene.png", "--compact-paths",
        "--expect-svg-digest", svgDigest, "--json",
      ], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("SCENE_RASTER_SVG_DIGEST_MISMATCH");
      await expect(access(join(dir, "scene.png"))).rejects.toThrow();
    });

    it.each([
      ["rasterize", "--expect-svg-digest"],
      ["rasterize", "--expect-svg-digest", "sha256:xyz"],
      ["rasterize", "--expect-svg-digest", "sha256:" + "a".repeat(64) + "\n"],
      ["rasterize", "--expect-svg-digest", "sha256:" + "A".repeat(64)],
      ["rasterize", "--expect-svg-digest", "sha256:" + "a".repeat(64), "--expect-svg-digest", "sha256:" + "b".repeat(64)],
      ["compile", "--expect-svg-digest", "sha256:" + "a".repeat(64)],
    ])("rejects invalid raster digest arguments %#", async (action, ...options) => {
      const dir = await makeTestDir();
      const cap = capture();
      expect(await runSceneCli([action, "absent.json", "--output", "absent.out", "--json", ...options], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0]).toMatchObject({
        code: "USAGE_ERROR", message: expect.stringContaining("--expect-svg-digest"),
      });
    });

    const directSource = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><title>Fixture</title><path d="M 0 0 H 8 V 8 Z" /></svg>';

    it("requires an expected digest for direct SVG rendering", async () => {
      const dir = await makeTestDir();
      const cap = capture();
      expect(await runSceneCli(["rasterize", "missing.svg", "--svg-source", "--output", "out.png", "--json"], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("USAGE_ERROR");
    });

    it.each([
      ["rasterize", "--viewbox-size"],
      ["import-svg", "--svg-source", "--viewbox-size"],
      ["rasterize", "--svg-source", "--viewbox-size", "--viewbox-size"],
    ])("rejects invalid grid rasterization arguments %#", async (action, ...flags) => {
      const dir = await makeTestDir();
      const cap = capture();
      expect(await runSceneCli([
        action, "missing.svg", ...flags, "--output", "out.png", "--json",
      ], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0]).toMatchObject({
        code: "USAGE_ERROR", message: expect.stringContaining("--viewbox-size"),
      });
    });

    it("refuses a grid render that would change the reviewed framing", async () => {
      const dir = await makeTestDir();
      const input = { ...sampleValidScene, artboard: {
        width: 32, height: 16, viewBox: [0, 0, 16, 16],
      } };
      await writeFile(join(dir, "scene.json"), JSON.stringify(input));
      const compiled = capture();
      expect(await runSceneCli(["compile", "scene.json", "--output", "source.svg", "--json"], dir, compiled.io)).toBe(0);
      const { svgDigest } = JSON.parse(compiled.stdout()).data.receipt;
      const cap = capture();
      expect(await runSceneCli([
        "rasterize", "source.svg", "--svg-source", "--expect-svg-digest", svgDigest,
        "--viewbox-size", "--output", "out.png", "--json",
      ], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("SCENE_RASTER_SIZE_INVALID");
      await expect(access(join(dir, "out.png"))).rejects.toThrow();
    });

    it.each([
      [directSource, "SCENE_RASTER_SVG_REJECTED"],
      [directSource.replace("</svg>", "<script/></svg>"), "SCENE_RASTER_SVG_REJECTED"],
      [directSource.replace('d="', 'onclick="noop" d="'), "SCENE_RASTER_SVG_REJECTED"],
      [directSource.replace("<path", '<use href="https://example.invalid/element"/><path'), "SCENE_RASTER_SVG_REJECTED"],
      [directSource.padEnd(16_000_000), "SCENE_RASTER_SVG_REJECTED"],
      [directSource.padEnd(16_000_001), "SCENE_FILE_LIMIT_EXCEEDED"],
    ])("refuses inadmissible direct SVG before publishing a PNG %#", async (input, code) => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "source.svg"), input);
      const digest = "sha256:" + createHash("sha256").update(input).digest("hex");
      const cap = capture();
      expect(await runSceneCli([
        "rasterize", "source.svg", "--svg-source", "--expect-svg-digest", digest, "--output", "out.png", "--json",
      ], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe(code);
      await expect(access(join(dir, "out.png"))).rejects.toThrow();
    });

    it("rejects a changed direct SVG even when the replacement also compiles", async () => {
      const dir = await makeTestDir();
      await writeFile(join(dir, "scene.json"), JSON.stringify(sampleValidScene));
      expect(await runSceneCli(["compile", "scene.json", "--output", "source.svg"], dir, capture().io)).toBe(0);
      const cap = capture();
      expect(await runSceneCli([
        "rasterize", "source.svg", "--svg-source", "--expect-svg-digest", "sha256:" + "0".repeat(64),
        "--output", "out.png", "--json",
      ], dir, cap.io)).toBe(1);
      expect(JSON.parse(cap.stdout()).diagnostics[0].code).toBe("SCENE_RASTER_SVG_DIGEST_MISMATCH");
      await expect(access(join(dir, "out.png"))).rejects.toThrow();
    });

    it("requires an output and a whole-pixel artboard before loading the renderer", async () => {
      const dir = await makeTestDir();
      const input = { ...sampleValidScene, artboard: { ...sampleValidScene.artboard, width: 1440.5 } };
      await writeFile(join(dir, "scene.json"), JSON.stringify(input));
      const missing = capture();
      expect(await runSceneCli(["rasterize", "scene.json"], dir, missing.io)).toBe(1);
      expect(missing.stderr()).toContain("requires --output");
      const invalid = capture();
      expect(await runSceneCli(["rasterize", "scene.json", "--output", "scene.png", "--json"], dir, invalid.io)).toBe(1);
      expect(JSON.parse(invalid.stdout()).diagnostics[0].code).toBe("SCENE_RASTER_SIZE_INVALID");
      await expect(access(join(dir, "scene.png"))).rejects.toThrow();
    });
  });

  describe("direct runSceneCli invocation", () => {
    it("can be invoked directly without runCli prefix", async () => {
      const dir = await makeTestDir();
      const sceneFile = join(dir, "scene.json");
      await writeFile(sceneFile, JSON.stringify(sampleValidScene, null, 2));

      const cap = capture();
      const exitCode = await runSceneCli(["validate", sceneFile, "--json"], dir, cap.io);
      expect(exitCode).toBe(0);

      const envelope = JSON.parse(cap.stdout());
      expect(envelope.status).toBe("ok");
      expect(envelope.data.action).toBe("validate");
    });
  });

  describe("general dispatch and help", () => {
    it("requires a subcommand when invoked as 'tfsb scene'", async () => {
      const cap = capture();
      expect(await runCli(["scene"], "/tmp", cap.io)).toBe(1);
      expect(cap.stderr()).toContain("scene requires validate, inspect, or compile");
    });

    it("rejects unknown scene action", async () => {
      const cap = capture();
      expect(await runCli(["scene", "destroy"], "/tmp", cap.io)).toBe(1);
      expect(cap.stderr()).toContain("Unknown scene action 'destroy'");
    });

    it.each(["--help", "-h"])("prints scene-local help for %s", async (flag) => {
      const cap = capture();
      expect(await runCli(["scene", flag], "/tmp", cap.io)).toBe(0);
      expect(cap.stdout()).toContain("tfsb scene trace-webp <webp>");
      expect(cap.stdout()).toContain("tfsb scene export-webp <reviewed.svg>");
      expect(cap.stderr()).toBe("");
    });

    it("includes scene commands in tfsb --help", async () => {
      const cap = capture();
      expect(await runCli(["--help"], "/tmp", cap.io)).toBe(0);
      expect(cap.stdout()).toContain("tfsb scene validate <json> [--json]");
      expect(cap.stdout()).toContain("tfsb scene inspect <json> [--compact-paths] [--json]");
      expect(cap.stdout()).toContain("tfsb scene compile <json> --output <absent.svg> [--palette <json>] [--compact-paths] [--illustration-source] [--dry-run] [--json]");
    });
  });
});

describe("exact-area WebP scene export", () => {
  it.each([
    ["compile", ["--resample", "area", "--output-width", "4"]],
    ["export-webp", ["--resample", "area"]],
    ["export-webp", ["--resample", "Area", "--output-width", "4"]],
    ["export-webp", ["--resample", "area", "--output-width", "4", "--resample", "area"]],
    ["export-webp", ["--resample", "area", "--output-width", "4", "--resize-filter", "Box"]],
    ["export-webp", ["--resize-filter", "Box", "--output-width", "4", "--resample", "area"]],
  ] as const)("refuses ambiguous or unsupported area options before IO (%s %j)", async (action, flags) => {
    const dir = await makeTestDir();
    const run = capture();
    expect(await runSceneCli([action, "missing.svg", ...flags, "--expect-svg-digest", "sha256:" + "0".repeat(64),
      "--output", "absent.webp", "--json"], dir, run.io)).toBe(1);
    expect(JSON.parse(run.stdout())).toMatchObject({ diagnostics: [{ code: "USAGE_ERROR" }] });
    expect(await readdir(dir)).toEqual([]);
  });

  for (const [fillOpacity, alpha] of [[1, "opaque"], [0.5, "has-alpha"]] as const) {
    it(`reports real RGB6 lossless alpha for fill opacity ${fillOpacity}`, async ({ skip }) => {
      const raster = await loadRasterCapability();
      const encoder = await probeMagickDerivativeCapability();
      if (!raster.available || !encoder.available) { skip("Qualified rasterizer and ImageMagick required."); return; }
      const dir = await makeTestDir();
      const compiled = compileScene({
        ...sampleValidScene,
        artboard: { width: 16, height: 16, viewBox: [0, 0, 16, 16] },
        elements: [{ type: "rect", id: "cover", x: 0, y: 0, width: 16, height: 16,
          presentation: { fill: { type: "solid", color: "#234567" }, fillOpacity } }],
      });
      if (!compiled.ok) throw new Error("Expected canonical scene.");
      const svg = Buffer.from(compiled.value.svg);
      await writeFile(join(dir, "canvas.svg"), svg);
      const run = capture();
      expect(await runSceneCli(["export-webp", "canvas.svg", "--expect-svg-digest", computeSha256(svg),
        "--output-width", "8", "--output", "out.webp", "--resample", "area", "--rgb6", "--json"],
      dir, run.io), run.stdout()).toBe(0);
      const { data } = JSON.parse(run.stdout()) as { data: SceneWebpJsonData };
      const output = await readFile(join(dir, "out.webp"));
      expect(data.receipt).toMatchObject({ alpha, width: 8, height: 8, outputSha256: computeSha256(output) });
      expect(output.toString("ascii", 12, 16)).toBe("VP8L");
      expect(Boolean(output.readUInt32LE(21) & (1 << 28))).toBe(alpha === "has-alpha");
    });
  }

  it("binds source and output dimensions to a separate recipe and preserves the legacy size rule", async ({ skip }) => {
    const raster = await loadRasterCapability();
    const encoder = await probeMagickDerivativeCapability();
    if (!raster.available || !encoder.available) { skip("Qualified rasterizer and ImageMagick required."); return; }
    const dir = await makeTestDir();
    const png = rgbaPng(8, 6, Uint8Array.from({ length: 8 * 6 * 4 }, (_, index) =>
      [32, 80, 193, 160][index % 4]!));
    const scene = traceRasterScene(decodeStrictPng(png), { nativeDetail: true, preserveAlpha: true });
    const compiled = compileScene(scene);
    if (!compiled.ok) throw new Error("Expected canonical scene.");
    const bytes = Buffer.from(compiled.value.svg);
    await writeFile(join(dir, "art.svg"), bytes);
    const args = ["export-webp", "art.svg", "--expect-svg-digest", computeSha256(bytes), "--viewbox-size",
      "--output-width", "5", "--output", "out.webp", "--json"];
    const legacy = capture();
    expect(await runSceneCli(args, dir, legacy.io)).toBe(1);
    expect(JSON.parse(legacy.stdout())).toMatchObject({ diagnostics: [{ code: "SCENE_WEBP_SIZE_INVALID" }] });

    const run = capture();
    expect(await runSceneCli([...args, "--resample", "area"], dir, run.io), run.stdout()).toBe(0);
    const { data } = JSON.parse(run.stdout()) as { data: SceneWebpJsonData };
    expect(data.recipe).toMatchObject({
      schemaVersion: 3, sourceWidth: 8, sourceHeight: 6, sourceSha256: data.pngDigest,
      output: { width: 5, height: 4, chroma: "sharp-yuv", resample: "area-srgb-alpha-weighted-v1" },
    });
    expect(data.receipt).toMatchObject({ width: 5, height: 4, recipeDigest: data.recipe.recipeDigest });
    expect(data.receipt.outputSha256).toBe(computeSha256(await readFile(join(dir, "out.webp"))));
    expect(validateRasterDerivativeAreaRecipe(data.recipe)).toEqual(data.recipe);
    expect(() => validateRasterDerivativeRecipe(data.recipe)).toThrow();
    expect(() => validateRasterDerivativeAreaRecipe({ ...data.recipe, sourceWidth: 9 })).toThrow();
    expect(() => validateRasterDerivativeAreaRecipe({ ...data.recipe,
      output: { ...data.recipe.output, filter: "Box" },
    })).toThrow();
    const collision = capture();
    expect(await runSceneCli([...args, "--resample", "area"], dir, collision.io)).toBe(1);
    expect(data.receipt.outputSha256).toBe(computeSha256(await readFile(join(dir, "out.webp"))));
  });
});
