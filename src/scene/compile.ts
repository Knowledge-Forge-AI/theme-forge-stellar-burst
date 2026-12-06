import {
  DiagnosticError,
  diagnostic,
  fail,
  type DiagnosticContext,
} from "../diagnostics.js";
import { computeSha256 } from "../digests.js";
import type { Result } from "./types.js";
import {
  canonicalJsonStringify,
  computeCanonicalDigest,
  computeTextDigest,
} from "./canonical.js";
import {
  HIGH_DETAIL_SCENE_LIMITS,
  ILLUSTRATION_SCENE_LIMITS,
  PREVIOUS_NATIVE_SCENE_LIMITS,
  SCENE_COMPATIBILITY,
  SCENE_COMPILER_LEVEL,
  SCENE_LIMITS,
  SCENE_SCHEMA,
} from "./constants.js";
import { emitSvg } from "./emit.js";
import {
  computeElementBounds,
  lowerConnectorToElements,
  type ElementBounds,
} from "./geometry.js";
import {
  FORGE_GRID_LABEL_V1_DIGEST,
} from "./glyphs/catalog.js";
import {
  computeLabelMetrics,
  lowerLabelToPath,
} from "./glyphs/labels.js";
import { lowerLayout } from "./layout.js";
import type {
  DiagramNodeElement,
  RectElement,
  SceneCompileOptions,
  SceneCompileResult,
  SceneInspectionResult,
  SceneMetrics,
  SceneReceipt,
  SceneElement,
  SymbolDef,
  VectorScene,
} from "./types.js";
import { countTextPathSegments, validateScene, validateSceneForOutput } from "./validate.js";
import {
  compactCanonicalPathData,
  compactCanonicalPathOperands,
  mapScenePaths,
  partitionSceneElements,
  suggestPathSplits,
  type PathSplitCandidates,
} from "./path-canonical.js";

function serializeScene(
  scene: VectorScene,
  fitInput = false,
  paths?: Pick<ReturnType<typeof validateSceneForOutput>, "formatPath" | "formatCompactPath">,
): string {
  const expanded = canonicalJsonStringify(paths === undefined ? scene : mapScenePaths(scene, paths.formatPath));
  if (fitInput && Buffer.byteLength(expanded, "utf8") > SCENE_LIMITS.maxInputBytes) {
    // Keep the smallest existing spelling so an interactive edit has room to grow.
    const compact = paths?.formatCompactPath ?? ((path: string) => compactCanonicalPathOperands(compactCanonicalPathData(path)));
    return canonicalJsonStringify(mapScenePaths(scene, compact));
  }
  return expanded;
}

function checkEmissionBudget(scene: VectorScene, ctx: DiagnosticContext): void {
  let bytes = 4096;
  const add = (n: number): void => {
    bytes += n;
    if (bytes > SCENE_LIMITS.maxOutputBytes) fail(ctx, "SCENE_OUTPUT_LIMIT", "Conservative SVG output estimate exceeds 32 MiB.");
  };
  const label = (text: string): void => add(countTextPathSegments(text) * 660 + text.length * 6);
  const visit = (items: readonly SceneElement[]): void => {
    for (const item of items) {
      add(2000);
      if (item.type === "path") add(item.d.length);
      else if (item.type === "label") label(item.text);
      else if (item.type === "diagramNode" && item.label !== undefined) label(item.label);
      else if (item.type === "group") visit(item.children);
      else if (item.type === "polygon" || item.type === "polyline") add(item.points.length * 660);
      else if (item.type === "connector") add(((item.waypoints?.length ?? 0) + 10) * 660);
    }
  };
  visit(scene.elements);
  for (const symbol of scene.definitions?.symbols ?? []) { add(2000); visit(symbol.elements); }
  for (const gradient of scene.definitions?.gradients ?? []) add(2000 + gradient.stops.length * 700);
}

function sceneWarnings(scene: VectorScene): string[] {
  const warnings: string[] = [];
  const visit = (items: readonly SceneElement[], path: string): void => {
    items.forEach((item, index) => {
      const location = `${path}[${index}]`;
      if ((item.type === "rect" || item.type === "diagramNode") && (item.width === 0 || item.height === 0) || item.type === "circle" && item.r === 0 || item.type === "ellipse" && (item.rx === 0 || item.ry === 0) || item.type === "line" && item.x1 === item.x2 && item.y1 === item.y2) warnings.push(`${item.type === "circle" ? "Zero-radius circle" : item.type === "ellipse" ? "Zero-radius ellipse" : item.type === "line" ? "Zero-length line" : "Zero-area rect"} at ${location}.`);
      if (item.type === "group") visit(item.children, `${location}.children`);
    });
  };
  visit(scene.elements, "elements");
  scene.definitions?.symbols?.forEach((symbol, index) => visit(symbol.elements, `definitions.symbols[${index}].elements`));
  return warnings;
}

/** Report valid contour gaps without compiling or changing the scene. */
export function inspectScenePathSplits(input: unknown, pathId: unknown): Result<PathSplitCandidates> {
  if (typeof pathId !== "string") {
    return { ok: false, diagnostics: [diagnostic({ operation: "validate", domain: "scene" },
      "SCENE_INVALID_PATH_EDITS", "Cut suggestions require a local path ID.")] };
  }
  const validation = validateScene(input);
  if (!validation.ok) return validation;
  try {
    return { ok: true, value: suggestPathSplits(validation.value.scene, pathId) };
  } catch (error) {
    if (!(error instanceof DiagnosticError)) throw error;
    return { ok: false, diagnostics: [error.diagnostic] };
  }
}

export function canonicalizeScene(input: unknown, options?: { readonly fitInput?: boolean }): Result<string> {
  return serializeValidatedScene(validateSceneForOutput(input), options?.fitInput);
}

export function canonicalizeSceneRevision(
  input: unknown,
  revise: (scene: VectorScene, metrics: SceneMetrics) => unknown,
): Result<string> {
  return serializeValidatedScene(validateSceneForOutput(input, revise), true);
}

export function partitionScenePath(source: unknown, request: unknown): Result<string> {
  try {
    return canonicalizeSceneRevision(source, scene => partitionSceneElements(scene, request));
  } catch (error) {
    if (!(error instanceof DiagnosticError)) throw error;
    return { ok: false, diagnostics: [error.diagnostic] };
  }
}

function serializeValidatedScene(
  validation: ReturnType<typeof validateSceneForOutput>,
  fitInput?: boolean,
): Result<string> {
  const { result } = validation;
  if (!result.ok) return result;
  try {
    return { ok: true, value: serializeScene(result.value.scene, fitInput, validation) };
  } catch { return { ok: false, diagnostics: [diagnostic({ operation: "validate", domain: "scene" }, "SCENE_CANONICAL_LIMIT", "Scene cannot be represented within canonical output limits.")] }; }
}

/**
 * Lower all diagramNodes, connectors, and labels to basic SVG shapes/paths.
 */
function lowerHighLevelElements(
  elements: readonly SceneElement[],
  boundsMap: ReadonlyMap<string, ElementBounds>,
  symbolsById: ReadonlyMap<string, SymbolDef>,
  ctx: DiagnosticContext,
): readonly SceneElement[] {
  const result: SceneElement[] = [];

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]!;
    const loc = `elements[${i}]`;

    switch (el.type) {
      case "diagramNode": {
        // Lower to rect + optional centered label path
        const rect: RectElement = {
          type: "rect",
          x: el.x,
          y: el.y,
          width: el.width,
          height: el.height,
          ...(el.rx !== undefined ? { rx: el.rx } : {}),
          ...(el.ry !== undefined ? { ry: el.ry } : {}),
          bounds: [el.x, el.y, el.width, el.height],
        };
        const children: SceneElement[] = [rect];

        if (el.label !== undefined && el.label.trim() !== "") {
          const scale = el.labelScale ?? 1;
          const lm = computeLabelMetrics(el.label, scale, 10, 0, 0, "left");
          const labelX = el.x + (el.width - lm.width) / 2;
          const labelY = el.y + (el.height - lm.height) / 2;

          const labelPath = lowerLabelToPath(
            {
              type: "label",
              text: el.label,
              x: labelX,
              y: labelY,
              scale,
              ...(el.labelColor !== undefined ? { color: el.labelColor } : {}),
            },
            ctx,
            `${loc}.label`,
          );
          const accessibleLabelPath: SceneElement = (el.presentation?.ariaHidden === true)
            ? labelPath
            : ({ ...labelPath, ariaLabel: el.label } as unknown as SceneElement);
          children.push(accessibleLabelPath);
        }
        result.push({ type: "group", id: el.id, children, ...(el.transform ? { transform: el.transform } : {}), ...(el.presentation ? { presentation: el.presentation } : {}) });
        break;
      }

      case "connector": {
        const loweredPaths = lowerConnectorToElements(el, boundsMap, ctx, loc);
        const children = loweredPaths.map(({ id: _id, transform: _transform, presentation, ...path }) => {
          const { opacity: _opacity, ariaHidden: _ariaHidden, ...paint } = presentation ?? {};
          return { ...path, presentation: paint };
        });
        result.push({ type: "group", ...(el.id ? { id: el.id } : {}), children, ...(el.transform ? { transform: el.transform } : {}), ...(el.presentation ? { presentation: el.presentation } : {}) });
        break;
      }

      case "label": {
        const lowered = lowerLabelToPath(el, ctx, loc);
        const accessibleLowered: SceneElement = (el.presentation?.ariaHidden === true)
          ? lowered
          : ({ ...lowered, ariaLabel: el.text } as unknown as SceneElement);
        result.push(accessibleLowered);
        break;
      }

      case "group": {
        const localBounds = new Map<string, ElementBounds>();
        for (const child of el.children) {
          const bounds = computeElementBounds(child, symbolsById);
          if (child.id !== undefined && bounds !== undefined) localBounds.set(child.id, bounds);
        }
        const loweredChildren = lowerHighLevelElements(
          el.children,
          localBounds,
          symbolsById,
          ctx,
        );
        result.push({
          ...el,
          children: loweredChildren,
        });
        break;
      }

      case "use": {
        const symbol = symbolsById.get(el.href.slice(1))!;
        result.push({ ...el, width: el.width ?? symbol.viewBox[2], height: el.height ?? symbol.viewBox[3] });
        break;
      }
      default: {
        result.push(el);
        break;
      }
    }
  }

  return result;
}

/**
 * Lowers a complete VectorScene into emitted-ready SVG geometry.
 */
export function lowerScene(
  scene: VectorScene,
  ctx: DiagnosticContext,
): VectorScene {
  const symbolsById = new Map<string, SymbolDef>();
  if (scene.definitions?.symbols !== undefined) {
    for (const s of scene.definitions.symbols) {
      symbolsById.set(s.id, s);
    }
  }

  // 1. Lower layout directives
  const postLayoutElements = lowerLayout(
    scene.elements,
    scene.layout,
    symbolsById,
    ctx,
    "$.layout",
  );

  // 2. Compute bounds map of elements with IDs for connectors
  const boundsMap = new Map<string, ElementBounds>();
  function registerBounds(items: readonly SceneElement[]): void {
    for (const item of items) {
      if (item.id !== undefined) {
        const b = computeElementBounds(item, symbolsById);
        if (b !== undefined) {
          boundsMap.set(item.id, b);
        }
      }
    }
  }
  registerBounds(postLayoutElements);

  // 3. Lower diagramNodes, connectors, and labels
  const fullyLoweredElements = lowerHighLevelElements(
    postLayoutElements,
    boundsMap,
    symbolsById,
    ctx,
  );

  // Lower symbol elements too
  let loweredSymbols: SymbolDef[] | undefined;
  if (scene.definitions?.symbols !== undefined) {
    loweredSymbols = scene.definitions.symbols.map((sym) => {
      const local = new Map<string, ElementBounds>();
      for (const element of sym.elements) {
        const bounds = computeElementBounds(element, symbolsById);
        if (element.id !== undefined && bounds !== undefined) local.set(element.id, bounds);
      }
      return { ...sym, elements: lowerHighLevelElements(sym.elements, local, symbolsById, ctx) };
    });
  }

  return {
    ...scene,
    elements: fullyLoweredElements,
    ...(loweredSymbols !== undefined
      ? {
          definitions: {
            ...scene.definitions,
            symbols: loweredSymbols,
          },
        }
      : {}),
  };
}

/**
 * Compile a VectorScene to deterministic SVG string and execution receipt.
 * Accepts `unknown` input.
 */
export function compileScene(
  input: unknown,
  options?: SceneCompileOptions,
): SceneCompileResult {
  const ctx: DiagnosticContext = {
    operation: "build",
    domain: "scene" as any,
  };

  try {
    const { result: valResult, formatPath } = validateSceneForOutput(input);
    if (!valResult.ok) {
      return { ok: false, diagnostics: valResult.diagnostics };
    }

    const { metrics } = valResult.value;
    const scene = mapScenePaths(valResult.value.scene, formatPath);
    checkEmissionBudget(scene, ctx);
    const source = serializeScene(scene, options?.fitInput);
    if (options?.fitInput && Buffer.byteLength(source, "utf8") > SCENE_LIMITS.maxInputBytes) {
      fail(ctx, "SCENE_INPUT_LIMIT", "Canonical scene exceeds the editable scene size limit.");
    }
    const sourceDigest = computeTextDigest(source);

    const lowered = lowerScene(scene, ctx);
    const svg = emitSvg(lowered, ctx, options?.compactPaths);
    const svgDigest = computeSha256(Buffer.from(svg, "utf8"));

    const tokenDigest =
      scene.tokenBindings !== undefined
        ? computeCanonicalDigest(scene.tokenBindings)
        : computeCanonicalDigest({});

    const segments = metrics.pathSegmentCount;
    // Retain the earlier receipt limits for scenes that fit those budgets.
    const limits = [SCENE_LIMITS, HIGH_DETAIL_SCENE_LIMITS, PREVIOUS_NATIVE_SCENE_LIMITS]
      .find((budget) => segments <= budget.maxAggregatePathSegments) ?? ILLUSTRATION_SCENE_LIMITS;
    const receipt: SceneReceipt = {
      schema: "tfsb.scene-compile-receipt-v1",
      limits,
      diagnostics: sceneWarnings(scene),
      sourceSnapshotDigest: computeCanonicalDigest(scene.provenance ?? {}),
      sceneSchema: SCENE_SCHEMA,
      sceneCompatibility: SCENE_COMPATIBILITY,
      sceneCompilerLevel: SCENE_COMPILER_LEVEL,
      sourceDigest,
      svgDigest,
      profile: scene.profile,
      artboard: scene.artboard,
      glyphCatalogDigest: FORGE_GRID_LABEL_V1_DIGEST,
      tokenDigest,
      metrics,
    };

    return {
      ok: true,
      value: {
        svg: options?.dryRun ? "" : svg,
        receipt,
        metrics,
        ...(options?.fitInput ? { canonicalJson: source } : {}),
      },
    };
  } catch (error) {
    if (error instanceof DiagnosticError) {
      return { ok: false, diagnostics: [error.diagnostic] };
    }
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          ctx,
          "SCENE_COMPILE_ERROR",
          "Scene could not be compiled within the supported geometry and output limits.",
        ),
      ],
    };
  }
}

/**
 * Inspect a VectorScene, returning parsed scene, metrics, receipt, and warnings.
 * Accepts `unknown` input.
 */
export function inspectScene(
  input: unknown,
  options?: Pick<SceneCompileOptions, "compactPaths">,
): SceneInspectionResult {
  const ctx: DiagnosticContext = {
    operation: "check",
    domain: "scene" as any,
  };

  try {
    const compileRes = compileScene(input, { compactPaths: options?.compactPaths ?? false });
    if (!compileRes.ok) {
      return { ok: false, diagnostics: compileRes.diagnostics };
    }

    const valResult = validateScene(input);
    if (!valResult.ok) {
      return { ok: false, diagnostics: valResult.diagnostics };
    }

    const { scene, metrics } = valResult.value;
    const warnings = [...compileRes.value.receipt.diagnostics];

    return {
      ok: true,
      value: {
        scene,
        metrics,
        receipt: compileRes.value.receipt,
        svgBytes: Buffer.byteLength(compileRes.value.svg, "utf8"),
        warnings,
      },
    };
  } catch (error) {
    if (error instanceof DiagnosticError) {
      return { ok: false, diagnostics: [error.diagnostic] };
    }
    throw error;
  }
}
