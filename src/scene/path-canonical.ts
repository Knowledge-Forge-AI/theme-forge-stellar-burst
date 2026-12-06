import { DiagnosticError, diagnostic } from "../diagnostics.js";
import { isLocalId, parseHexColor, parsePathData } from "../primitives.js";
import { formatCanonicalNumber } from "./canonical.js";
import { SCENE_LIMITS } from "./constants.js";
import { shortPathIntegerEnd } from "../path-number.js";
import type { GroupElement, PathElement, SceneElement, VectorScene } from "./types.js";

const PATH_ARITY: Readonly<Record<string, number>> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const PATH_COMMANDS = "AaCcHhLlMmQqSsTtVvZz";

// Input has already passed the existing SVG parser. This is an operand spelling
// pass, not a second accepting path grammar. Arc flags are single digits even
// when the source omits whitespace between flags and the following coordinate.
export function canonicalPathData(validated: string): string {
  return canonicalPathWithCount(validated).data;
}

export function canonicalPathWithCount(validated: string): { readonly data: string; readonly segments: number } {
  const output: string[] = [];
  const segments = measureCanonicalPath(validated, output);
  return { data: output.join(" "), segments };
}

export function countCanonicalPathSegments(validated: string): number {
  return measureCanonicalPath(validated);
}

function measureCanonicalPath(validated: string, output?: string[]): number {
  const number = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
  let position = 0, argument = 0, command = "";
  let bytes = 0, segments = 0;
  while (position < validated.length) {
    const char = validated[position]!;
    if (char === " " || char === "," || (char < " " || char > "~") && /\s/.test(char)) {
      position++;
      continue;
    }
    let token: string;
    if (PATH_COMMANDS.includes(char)) {
      command = char.toUpperCase(); argument = 0; token = char; position++;
      if (command === "Z") segments++;
    } else if (command === "A" && (argument === 3 || argument === 4)) {
      token = char; position++; argument = (argument + 1) % 7;
    } else {
      const count = PATH_ARITY[command];
      if (!count) throw new TypeError("Unvalidated scene path.");
      const integerEnd = shortPathIntegerEnd(validated, position);
      if (integerEnd !== 0) {
        token = validated.slice(position, integerEnd);
        position = integerEnd;
      } else {
        number.lastIndex = position;
        const match = number.exec(validated);
        if (match === null) throw new TypeError("Unvalidated scene path.");
        token = formatCanonicalNumber(Number(match[0]));
        position = number.lastIndex;
      }
      argument = (argument + 1) % count;
      if (argument === 0) segments++;
    }
    bytes += token.length + (bytes === 0 ? 0 : 1);
    if (bytes > SCENE_LIMITS.maxCanonicalPathBytes) throw new RangeError("Canonical path exceeds the 1 MiB output ceiling.");
    output?.push(token);
  }
  return bytes === 0 ? 0 : Math.max(1, segments);
}

/** Remove optional spacing from canonical path data. */
export function compactCanonicalPathData(path: string): string {
  return path.replace(/ +([AaCcHhLlMmQqSsTtVvZz]) *|([AaCcHhLlMmQqSsTtVvZz]) +/g, "$1$2");
}

/** Shorten canonical coordinate spelling while retaining operand boundaries. */
export function compactCanonicalPathOperands(path: string): string {
  return path.replace(/(?<![0-9.])(-?)0\.(?=[0-9])/g, "$1.").replace(/ +(?=-[0-9.])/g, "");
}

export function mapScenePaths(scene: VectorScene, formatPath: (data: string) => string): VectorScene {
  let bytes = 0;
  const visit = (items: readonly SceneElement[]): SceneElement[] => items.map((item) => {
    if (item.type === "group") return { ...item, children: visit(item.children) };
    if (item.type !== "path") return item;
    const d = formatPath(item.d);
    bytes += Buffer.byteLength(d);
    if (bytes > SCENE_LIMITS.maxCanonicalPathsBytes) throw new RangeError("Canonical scene paths exceed 16 MiB.");
    return { ...item, d };
  });
  const elements = visit(scene.elements);
  const symbols = scene.definitions?.symbols?.map((symbol) => ({ ...symbol, elements: visit(symbol.elements) }));
  return symbols ? { ...scene, elements, definitions: { ...scene.definitions, symbols } } : { ...scene, elements };
}

interface Contour {
  readonly commands: string[];
  readonly startX: number;
  readonly startY: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  closed: boolean;
}

interface ContourPartition {
  readonly before: string;
  readonly after: string;
}

function includePoint(contour: Contour, x: number, y: number): boolean {
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
  contour.minX = Math.min(contour.minX, x);
  contour.maxX = Math.max(contour.maxX, x);
  contour.minY = Math.min(contour.minY, y);
  contour.maxY = Math.max(contour.maxY, y);
  return true;
}

function visitIntegerContours(
  data: string,
  visit: (contour: Contour) => boolean,
): boolean {
  const tokens = canonicalPathData(data).split(" ");
  let contour: Contour | undefined;
  let implicitCommand: string | undefined;
  let x = 0;
  let y = 0;
  let index = 0;

  function integerOperand(): number | undefined {
    const token = tokens[index++];
    if (token === undefined || !/^-?\d+$/.test(token)) return undefined;
    const value = Number(token);
    return Number.isSafeInteger(value) ? value : undefined;
  }

  while (index < tokens.length) {
    const next = tokens[index]!;
    const command: string | undefined = PATH_COMMANDS.includes(next) ? tokens[index++] : implicitCommand;
    if (command === undefined) return false;
    const kind = command.toUpperCase();
    const relative = kind !== command;
    implicitCommand = command;
    if (kind === "M") {
      if (contour !== undefined && !visit(contour)) return false;
      const dx = integerOperand();
      const dy = integerOperand();
      if (dx === undefined || dy === undefined) return false;
      x = relative ? x + dx : dx;
      y = relative ? y + dy : dy;
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
      contour = {
        startX: x, startY: y, minX: x, maxX: x, minY: y, maxY: y, closed: false,
        commands: [`M ${x} ${y}`],
      };
      implicitCommand = relative ? "l" : "L";
      continue;
    }
    if (contour === undefined || contour.closed) return false;
    if (kind === "Z") {
      contour.commands.push("Z");
      contour.closed = true;
      implicitCommand = undefined;
      x = contour.startX;
      y = contour.startY;
      continue;
    }
    if (kind === "H" || kind === "V") {
      const coordinate = integerOperand();
      if (coordinate === undefined) return false;
      if (kind === "H") x = relative ? x + coordinate : coordinate;
      else y = relative ? y + coordinate : coordinate;
      if (!includePoint(contour, x, y)) return false;
      contour.commands.push(`${command} ${coordinate}`);
      continue;
    }
    if (kind !== "L" && kind !== "Q" && kind !== "C") return false;

    // Each Bézier stays inside the hull of its endpoints and control points.
    // Relative controls in a segment all use that segment's starting point.
    const originX = relative ? x : 0;
    const originY = relative ? y : 0;
    const operands = [command];
    for (let pair = 0; pair < PATH_ARITY[kind]!; pair += 2) {
      const dx = integerOperand();
      const dy = integerOperand();
      if (dx === undefined || dy === undefined) return false;
      x = originX + dx;
      y = originY + dy;
      if (!includePoint(contour, x, y)) return false;
      operands.push(String(dx), String(dy));
    }
    contour.commands.push(operands.join(" "));
  }

  return contour !== undefined && visit(contour);
}

/** Separate previously validated contours without cutting, closing, or reversing any of them. */
function partitionIntegerPath(data: string, axis: "x" | "y", cut: number): ContourPartition | undefined {
  const before: string[] = [];
  const after: string[] = [];
  const valid = visitIntegerContours(data, contour => {
    const min = axis === "x" ? contour.minX : contour.minY;
    const max = axis === "x" ? contour.maxX : contour.maxY;
    const side = max < cut ? before : min > cut ? after : undefined;
    if (side === undefined) return false;
    side.push(contour.commands.join(" "));
    return true;
  });
  if (!valid || before.length === 0 || after.length === 0) return undefined;
  return { before: before.join(" "), after: after.join(" ") };
}

export const CONTOUR_PAIR_ATTRIBUTE = "data-tfsb-contour-parts";

function contourPaint(path: PathElement): string | undefined {
  const presentation = path.presentation;
  if (path.transform?.length || path.bounds !== undefined || presentation?.fill?.type !== "solid" ||
      Object.keys(presentation).some(key => key !== "fill" && key !== "fillRule")) return undefined;
  return `${presentation.fill.color}:${presentation.fillRule ?? ""}`;
}

export function encodeAdjacentContourPaths(retained: PathElement, split: SceneElement | undefined) {
  const pair = retained.contourPair;
  if (pair === undefined || retained.id === undefined || split?.type !== "path" || split.id !== pair.id ||
      split.contourPair !== undefined) return undefined;
  const paint = contourPaint(retained);
  if (paint === undefined || paint !== contourPaint(split)) return undefined;
  const encoded = encodeContourPair({ retained: { id: retained.id, d: retained.d },
    split: { id: pair.id, d: split.d }, axis: pair.axis, cut: pair.cut });
  return encoded !== undefined && encoded.d.length <= SCENE_LIMITS.maxPathBytes ? encoded : undefined;
}

export function isContourPairGroup(group: GroupElement): boolean {
  return !group.transform?.length && group.bounds === undefined &&
    Object.keys(group.presentation ?? {}).every(key => key === "opacity");
}

const CONTOUR_PAIR_ATTRIBUTE_LIMIT = 320;
const CONTOUR_PAIR_ID_LIMIT = 128;

interface ContourRun {
  readonly id: string;
  readonly d: string;
}

interface ContourPair {
  readonly retained: ContourRun;
  readonly split: ContourRun;
  readonly axis: "x" | "y";
  readonly cut: number;
}

/** Restore two source paths only when the compact compound path proves the declared split. */
export function decodeContourPair(id: string, attribute: string, d: string): ContourPair | undefined {
  if (attribute.length > CONTOUR_PAIR_ATTRIBUTE_LIMIT || d.length > SCENE_LIMITS.maxCanonicalPathBytes) {
    return undefined;
  }
  const [version, retainedId, splitId, retainedText, splitText, axis, cutText, ...extra] = attribute.split(":");
  if (version !== "1" || retainedId !== id || splitId === undefined || splitId === id ||
      id.length > CONTOUR_PAIR_ID_LIMIT || splitId.length > CONTOUR_PAIR_ID_LIMIT ||
      !isLocalId(id) || !isLocalId(splitId) || /[^A-Za-z0-9_.-]/.test(id + splitId) || extra.length !== 0 ||
      (axis !== "x" && axis !== "y") || !retainedText || !splitText || cutText === undefined) return undefined;
  const retainedCount = Number(retainedText);
  const splitCount = Number(splitText);
  const cut = Number(cutText);
  const total = retainedCount + splitCount;
  if (!Number.isSafeInteger(cut) || String(cut) !== cutText ||
      !Number.isSafeInteger(retainedCount) || retainedCount < 1 || String(retainedCount) !== retainedText ||
      !Number.isSafeInteger(splitCount) || splitCount < 1 || String(splitCount) !== splitText ||
      total > d.length) return undefined;

  const retained: string[] = [];
  const split: string[] = [];
  let index = 0;
  try {
    const validated = parsePathData(d, { operation: "build", domain: "scene" }, "contourPair.d");
    const valid = visitIntegerContours(validated, (contour) => {
      if (index >= total) return false;
      const isRetained = index++ < retainedCount;
      const min = axis === "x" ? contour.minX : contour.minY;
      const max = axis === "x" ? contour.maxX : contour.maxY;
      if (isRetained ? min <= cut : max >= cut) return false;
      (isRetained ? retained : split).push(contour.commands.join(" "));
      return true;
    });
    if (!valid || index !== total) return undefined;
    const retainedPath = compactCanonicalPathData(retained.join(" "));
    const splitPath = compactCanonicalPathData(split.join(" "));
    // A relative moveto or implicit segment must not acquire a different
    // serialization merely because a second editable path was requested.
    if (retainedPath + splitPath !== d) return undefined;
    return { retained: { id, d: retainedPath }, split: { id: splitId, d: splitPath }, axis, cut };
  } catch (error) {
    if (error instanceof DiagnosticError || error instanceof RangeError) return undefined;
    throw error;
  }
}

/** Encode only the two canonical paths admitted by the inverse decoder. */
export function encodeContourPair(pair: ContourPair): { readonly attribute: string; readonly d: string } | undefined {
  if (pair.retained.d.length + pair.split.d.length > SCENE_LIMITS.maxCanonicalPathBytes) return undefined;
  const ctx = { operation: "build", domain: "scene" } as const;
  let retained: string;
  let split: string;
  try {
    // Scenes fitted to the input budget may omit separators before signed
    // operands. Normalize both paths before emitting the canonical SVG form.
    retained = compactCanonicalPathData(canonicalPathData(parsePathData(pair.retained.d, ctx, "contourPair.retained")));
    split = compactCanonicalPathData(canonicalPathData(parsePathData(pair.split.d, ctx, "contourPair.split")));
  } catch (error) {
    if (error instanceof DiagnosticError || error instanceof RangeError) return undefined;
    throw error;
  }
  if (retained.length + split.length > SCENE_LIMITS.maxCanonicalPathBytes) return undefined;
  const attribute = [
    1, pair.retained.id, pair.split.id, retained.split("M").length - 1, split.split("M").length - 1,
    pair.axis, pair.cut,
  ].join(":");
  const d = retained + split;
  const decoded = decodeContourPair(pair.retained.id, attribute, d);
  if (decoded?.retained.d !== retained || decoded.split.d !== split || decoded.split.id !== pair.split.id) {
    return undefined;
  }
  return { attribute, d };
}


function invalidPartition(message: string): never {
  throw new DiagnosticError(diagnostic({ operation: "build", domain: "scene" }, "SCENE_INVALID_PATH_EDITS", message));
}

interface GroupLocation {
  readonly index: number;
  readonly siblings: readonly SceneElement[];
  readonly group: GroupElement;
}

type PartitionTarget = {
  readonly index: number;
  readonly siblings: readonly SceneElement[];
  readonly path: SceneElement;
  readonly ancestors: readonly GroupLocation[];
};

function findPartitionTarget(
  siblings: readonly SceneElement[],
  id: string,
  ancestors: readonly GroupLocation[] = [],
): PartitionTarget | undefined {
  for (const [index, element] of siblings.entries()) {
    if (element.id === id) return { index, siblings, path: element, ancestors };
    if (element.type !== "group" || !isContourPairGroup(element)) continue;
    const target = findPartitionTarget(element.children, id, [...ancestors, { index, siblings, group: element }]);
    if (target !== undefined) return target;
  }
  return undefined;
}

function partitionablePath(scene: VectorScene, id: string) {
  if (scene.profile !== "illustration" || scene.layout?.length) {
    invalidPartition("Path partition requires an illustration without layout directives.");
  }
  const target = findPartitionTarget(scene.elements, id);
  const path = target?.path;
  if (target === undefined || path?.type !== "path" || contourPaint(path) === undefined) {
    invalidPartition("Path partition requires an untransformed solid-fill path at top level or inside groups with only optional opacity.");
  }
  const previous = target.siblings[target.index - 1];
  if (path.contourPair !== undefined || (previous?.type === "path" && previous.contourPair?.id === id)) {
    invalidPartition("A paired contour must become a separate paint operation before another split.");
  }
  return { ...target, path };
}

interface CutCandidate {
  readonly coordinate: number;
  readonly range: readonly [number, number];
  readonly beforeContours: number;
  readonly afterContours: number;
}

interface AxisCandidates {
  readonly available: number;
  readonly candidates: readonly CutCandidate[];
}

export interface PathSplitCandidates {
  readonly pathId: string;
  readonly vertical: AxisCandidates;
  readonly horizontal: AxisCandidates;
}

const MAX_CUT_SUGGESTIONS = 16;

interface ContourRange {
  readonly min: number;
  readonly max: number;
  // Expanded scene-path bytes plus the separator used before the next contour.
  readonly expandedBytes: number;
}

function axisCandidates(ranges: ContourRange[], joinedBytes: number): AxisCandidates {
  ranges.sort((left, right) => left.min - right.min);
  const gaps: Array<{ width: bigint; cut: CutCandidate }> = [];
  let rightEdge = ranges[0]!.max;
  let beforeBytes = 0;
  for (const [index, range] of ranges.entries()) {
    // Scene validation sees two expanded paths, neither with a trailing separator.
    if (range.min > rightEdge + 1 &&
        beforeBytes - 1 <= SCENE_LIMITS.maxPathBytes &&
        joinedBytes - beforeBytes - 1 <= SCENE_LIMITS.maxPathBytes) {
      // The intermediate distance can exceed Number.MAX_SAFE_INTEGER.
      const start = BigInt(rightEdge);
      const width = BigInt(range.min) - start;
      gaps.push({
        width,
        cut: {
          coordinate: Number(start + width / 2n),
          range: [rightEdge + 1, range.min - 1],
          beforeContours: index,
          afterContours: ranges.length - index,
        },
      });
    }
    rightEdge = Math.max(rightEdge, range.max);
    beforeBytes += range.expandedBytes;
  }
  gaps.sort((left, right) => left.width === right.width
    ? left.cut.coordinate - right.cut.coordinate
    : left.width > right.width ? -1 : 1);
  return { available: gaps.length, candidates: gaps.slice(0, MAX_CUT_SUGGESTIONS).map(gap => gap.cut) };
}

/** Give bounded representatives of gaps in the original eligible path. */
export function suggestPathSplits(scene: VectorScene, id: string): PathSplitCandidates {
  if (!isLocalId(id)) invalidPartition("Cut suggestions require a local path ID.");
  const { path } = partitionablePath(scene, id);
  const vertical: ContourRange[] = [];
  const horizontal: ContourRange[] = [];
  let joinedBytes = 0;
  let compoundBytes = 0;
  if (!visitIntegerContours(path.d, ({ minX, maxX, minY, maxY, commands }) => {
    const expanded = commands.join(" ");
    const expandedBytes = expanded.length + 1;
    joinedBytes += expandedBytes;
    // The compound SVG path concatenates compact contours. Each begins with M,
    // which removes the joining space during compaction.
    compoundBytes += compactCanonicalPathData(expanded).length;
    vertical.push({ min: minX, max: maxX, expandedBytes });
    horizontal.push({ min: minY, max: maxY, expandedBytes });
    return true;
  })) {
    invalidPartition("Cut suggestions require integer contours using M, L, H, V, Q, C and Z.");
  }
  if (compoundBytes > SCENE_LIMITS.maxPathBytes || id.length > CONTOUR_PAIR_ID_LIMIT) {
    const none = { available: 0, candidates: [] };
    return { pathId: id, vertical: none, horizontal: none };
  }
  return { pathId: id, vertical: axisCandidates(vertical, joinedBytes), horizontal: axisCandidates(horizontal, joinedBytes) };
}

/** An opt-in same-paint split leaves the retained path first in its original paint position. */
export function partitionSceneElements(scene: VectorScene, value: unknown): VectorScene {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidPartition("Provide splitPath with id, newId and exactly one cut coordinate.");
  }
  const request = value as Record<string, unknown>;
  const { id, newId } = request;
  const hasX = Object.hasOwn(request, "cutX");
  const hasY = Object.hasOwn(request, "cutY");
  const axis = hasX ? "x" : "y";
  const cut = request[hasX ? "cutX" : "cutY"];
  if (Object.keys(request).length !== 3 ||
      !Object.hasOwn(request, "id") || !Object.hasOwn(request, "newId") || hasX === hasY ||
      typeof id !== "string" || typeof newId !== "string" ||
      !isLocalId(id) || !isLocalId(newId) || newId === id ||
      typeof cut !== "number" || !Number.isSafeInteger(cut)) {
    invalidPartition("Provide splitPath with distinct local IDs and exactly one integer cutX or cutY.");
  }
  const { index, siblings, ancestors, path } = partitionablePath(scene, id);
  const partition = partitionIntegerPath(path.d, axis, cut);
  if (partition === undefined) {
    invalidPartition(axis === "x"
      ? "The vertical cut must separate integer contour bounds with clearance on both sides."
      : "The horizontal cut must separate integer contour bounds with clearance on both sides.");
  }
  const retained: PathElement = { ...path, d: partition.after, contourPair: { id: newId, axis, cut } };
  const separated: PathElement = { ...path, id: newId, d: partition.before };
  if (encodeAdjacentContourPaths(retained, separated) === undefined) {
    invalidPartition("The split exceeds the supported canonical contour pair limits.");
  }
  const split: SceneElement[] = [...siblings.slice(0, index), retained, separated, ...siblings.slice(index + 1)];
  const elements = ancestors.reduceRight<SceneElement[]>((children, location) => {
    const siblings = [...location.siblings];
    siblings[location.index] = { ...location.group, children };
    return siblings;
  }, split);
  return { ...scene, elements };
}

export function recolorPath(scene: VectorScene, value: unknown): VectorScene {
  if (scene.profile !== "illustration" || value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidPartition("Provide recolorPath with an id and color for an illustration.");
  }
  const request = value as Record<string, unknown>;
  const id = request["id"];
  if (Object.keys(request).length !== 2 || !Object.hasOwn(request, "id") || !Object.hasOwn(request, "color") ||
      typeof id !== "string" || !isLocalId(id)) {
    invalidPartition("Provide recolorPath with exactly one local id and one color.");
  }
  const color = parseHexColor(request["color"], { operation: "build", domain: "scene" }, "recolorPath.color");
  let changed = false;
  function visit(elements: readonly SceneElement[]): readonly SceneElement[] {
    return elements.map(element => {
      if (element.type === "group") return { ...element, children: visit(element.children) };
      if (element.type !== "path") return element;
      let current = element;
      if (element.contourPair !== undefined && (element.id === id || element.contourPair.id === id) &&
          element.presentation?.fill?.type === "solid" && element.presentation.fill.color !== color) {
        const { contourPair: _pair, ...unpaired } = element;
        current = unpaired;
      }
      if (element.id !== id) return current;
      if (current.presentation?.fill?.type !== "solid") {
        invalidPartition("Recoloring requires a path with an explicit solid fill.");
      }
      changed = true;
      return { ...current, presentation: { ...current.presentation, fill: { type: "solid", color } } };
    });
  }
  const elements = visit(scene.elements);
  if (!changed) invalidPartition("Recoloring must name an existing path in the illustration.");
  return { ...scene, elements };
}
