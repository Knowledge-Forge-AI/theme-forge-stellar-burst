import { DiagnosticError, diagnostic } from "../diagnostics.js";
import { isLocalId } from "../primitives.js";
import { formatCanonicalNumber } from "./canonical.js";
import { SCENE_LIMITS } from "./constants.js";
import { shortPathIntegerEnd } from "../path-number.js";
import type { SceneElement, VectorScene } from "./types.js";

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
  min: number;
  max: number;
  closed: boolean;
}

interface OrthogonalPartition {
  readonly before: string;
  readonly after: string;
}

function visitOrthogonalContours(
  data: string,
  axis: "x" | "y",
  visit: (contour: Contour) => boolean,
): boolean {
  const tokens = canonicalPathData(data).split(" ");
  let contour: Contour | undefined;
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
    const command = tokens[index++];
    if (command === "M" || command === "m") {
      if (contour !== undefined && !visit(contour)) return false;
      const dx = integerOperand();
      const dy = integerOperand();
      if (dx === undefined || dy === undefined) return false;
      x = command === "M" ? dx : x + dx;
      y = command === "M" ? dy : y + dy;
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
      const coordinate = axis === "x" ? x : y;
      contour = { startX: x, startY: y, min: coordinate, max: coordinate, commands: [`M ${x} ${y}`], closed: false };
      continue;
    }
    if (contour === undefined || contour.closed) return false;
    if (command === "Z" || command === "z") {
      contour.commands.push("Z");
      contour.closed = true;
      x = contour.startX;
      y = contour.startY;
      continue;
    }
    if (command !== "H" && command !== "h" && command !== "V" && command !== "v") return false;
    const coordinate = integerOperand();
    if (coordinate === undefined) return false;
    if (command === "H" || command === "h") {
      x = command === "H" ? coordinate : x + coordinate;
    } else {
      y = command === "V" ? coordinate : y + coordinate;
    }
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
    const position = axis === "x" ? x : y;
    contour.min = Math.min(contour.min, position);
    contour.max = Math.max(contour.max, position);
    contour.commands.push(`${command} ${coordinate}`);
  }

  return contour !== undefined && visit(contour);
}

/** Separate previously validated contours without cutting, closing, or reversing any of them. */
function partitionOrthogonalPath(data: string, axis: "x" | "y", cut: number): OrthogonalPartition | undefined {
  const before: string[] = [];
  const after: string[] = [];
  const valid = visitOrthogonalContours(data, axis, contour => {
    const side = contour.max < cut ? before : contour.min > cut ? after : undefined;
    if (side === undefined) return false;
    side.push(contour.commands.join(" "));
    return true;
  });
  if (!valid || before.length === 0 || after.length === 0) return undefined;
  return { before: before.join(" "), after: after.join(" ") };
}

function invalidPartition(message: string): never {
  throw new DiagnosticError(diagnostic({ operation: "build", domain: "scene" }, "SCENE_INVALID_PATH_EDITS", message));
}

function partitionablePath(scene: VectorScene, id: string) {
  if (scene.profile !== "illustration" || scene.layout?.length) {
    invalidPartition("Path partition requires an illustration without layout directives.");
  }
  const index = scene.elements.findIndex(element => element.id === id);
  const path = scene.elements[index];
  if (path?.type !== "path" || path.transform?.length || path.bounds !== undefined ||
      path.presentation?.fill?.type !== "solid" ||
      Object.keys(path.presentation).some(key => key !== "fill" && key !== "fillRule")) {
    invalidPartition("Path partition requires a top-level untransformed path with only a solid fill and optional fill rule.");
  }
  return { index, path };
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

function axisCandidates(data: string, axis: "x" | "y"): AxisCandidates {
  const ranges: Array<{ min: number; max: number; expandedBytes: number }> = [];
  let joinedBytes = 0;
  if (!visitOrthogonalContours(data, axis, ({ min, max, commands }) => {
    const expandedBytes = commands.join(" ").length + 1;
    joinedBytes += expandedBytes;
    ranges.push({ min, max, expandedBytes });
    return true;
  })) {
    invalidPartition("Cut suggestions require orthogonal integer contours.");
  }

  ranges.sort((left, right) => left.min - right.min);
  const gaps: Array<{ width: bigint; cut: CutCandidate }> = [];
  let rightEdge = ranges[0]!.max;
  let beforeBytes = 0;
  for (const [index, range] of ranges.entries()) {
    // Each output path drops the final joining space.
    if (range.min > rightEdge + 1 && beforeBytes - 1 <= SCENE_LIMITS.maxPathBytes &&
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

/** Give bounded representatives of gaps in the original top-level path. */
export function suggestPathSplits(scene: VectorScene, id: string): PathSplitCandidates {
  if (!isLocalId(id)) invalidPartition("Cut suggestions require a local path ID.");
  const { path } = partitionablePath(scene, id);
  return { pathId: id, vertical: axisCandidates(path.d, "x"), horizontal: axisCandidates(path.d, "y") };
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
  const { index, path } = partitionablePath(scene, id);
  const partition = partitionOrthogonalPath(path.d, axis, cut);
  if (partition === undefined) {
    invalidPartition(axis === "x"
      ? "The vertical cut must separate orthogonal integer contours with clearance on both sides."
      : "The horizontal cut must separate orthogonal integer contours with clearance on both sides.");
  }
  return {
    ...scene,
    elements: [
      ...scene.elements.slice(0, index),
      { ...path, d: partition.after },
      { ...path, id: newId, d: partition.before },
      ...scene.elements.slice(index + 1),
    ],
  };
}
