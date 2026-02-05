import type { TreeCursor } from "@lezer/common";
import { parser, terminals } from "lezer-fhirpath";
import type {
  QuestionnaireItem,
  QuestionnaireItemRegistry,
} from "../types/internal";
import { getItems } from "./questionnaire";

// --- Types ---

export type LabelSegment =
  | { type: "pill"; label: string; raw: string }
  | { type: "text"; value: string };

export type LabelResult =
  | { type: "labeled"; label: string; raw: string }
  | { type: "hybrid"; segments: LabelSegment[] }
  | { type: "raw"; raw: string };

type MatchedFragment = {
  from: number;
  to: number;
  /** The string literal that identifies the item (linkId or text) */
  itemIdentifier: string;
  modifier?: "first" | "last";
};

type VariableDefinition = {
  name: string;
  expression: string;
};

// Positioned AST node types (self-contained, with source positions)

type TerminalNode = {
  type: string;
  value: string;
  from: number;
  to: number;
};

type NonTerminalNode = {
  type: string;
  children: PositionedNode[];
  from: number;
  to: number;
};

type PositionedNode = TerminalNode | NonTerminalNode;

// --- Lezer helpers ---

function isTerminal(node: PositionedNode): node is TerminalNode {
  return !!node?.type && terminals.includes(node.type);
}

function buildPositionedNode(
  cursor: TreeCursor,
  input: string,
): PositionedNode {
  const type = cursor.node.type.name;
  const value = input.slice(cursor.from, cursor.to);
  const from = cursor.from;
  const to = cursor.to;

  const children: PositionedNode[] = [];

  if (cursor.firstChild()) {
    do {
      const child = buildPositionedNode(cursor, input);

      if (
        child.type === "(" ||
        child.type === ")" ||
        child.type === "[" ||
        child.type === "]" ||
        child.type === "," ||
        child.type === "." ||
        child.type === "%" ||
        child.type === "⚠" ||
        child.type === "LineComment" ||
        child.type === "BlockComment"
      ) {
        continue;
      }

      children.push(child);
    } while (cursor.nextSibling());
    cursor.parent();
  }

  return terminals.includes(type)
    ? ({ type, value, from, to } as PositionedNode)
    : ({ type, children, from, to } as PositionedNode);
}

// --- Pattern matching ---

type MatchResult = {
  itemIdentifier: string;
  modifier?: "first" | "last";
};

function flattenInvocationChain(
  node: PositionedNode,
): PositionedNode[] | undefined {
  if (node.type === "InvocationExpression" && !isTerminal(node)) {
    if (node.children.length !== 2) return undefined;
    const [left, right] = node.children;
    const leftChain = flattenInvocationChain(left);
    if (!leftChain) return undefined;
    return [...leftChain, right];
  }

  // Base case: a single node (ExternalConstant, Identifier, Function)
  return [node];
}

function collectStringLiterals(node: PositionedNode): string[] {
  if (isTerminal(node)) {
    if (node.type === "String") {
      return [node.value.slice(1, -1)]; // strip quotes
    }
    return [];
  }
  return node.children.flatMap(collectStringLiterals);
}

function collectIdentifiers(node: PositionedNode): string[] {
  if (isTerminal(node)) {
    return node.type === "Identifier" ? [node.value] : [];
  }
  return node.children.flatMap(collectIdentifiers);
}

function getFunctionName(node: PositionedNode): string | undefined {
  if (node.type !== "Function" || isTerminal(node)) return undefined;
  const nameNode = node.children[0];
  if (!nameNode || !isTerminal(nameNode)) return undefined;
  return nameNode.value;
}

function getFunctionArgs(node: PositionedNode): PositionedNode | undefined {
  if (node.type !== "Function" || isTerminal(node)) return undefined;
  return node.children[1]; // ParamList
}

/**
 * Tries to match an answer reference pattern in a positioned AST node.
 * Uses path-based analysis: flattens the invocation chain, then collects
 * identifiers (path segments), string literals (item identifiers), and
 * function names (modifiers) to determine the pattern shape.
 */
function matchAnswerPattern(node: PositionedNode): MatchResult | undefined {
  const chain = flattenInvocationChain(node);
  if (!chain || chain.length < 2) return undefined;

  // Step 1: Must start with %resource
  const start = chain[0];
  if (
    !start ||
    start.type !== "ExternalConstant" ||
    isTerminal(start) ||
    start.children.length !== 1 ||
    !isTerminal(start.children[0]) ||
    start.children[0].value !== "resource"
  ) {
    return undefined;
  }

  // Step 2: Walk the rest of the chain, collecting path segments and literals
  const path: string[] = [];
  const literals: string[] = [];
  let modifier: "first" | "last" | undefined;
  let answerSeen = false;

  for (let i = 1; i < chain.length; i++) {
    const node = chain[i];

    if (isTerminal(node) && node.type === "Identifier") {
      path.push(node.value);
      if (node.value === "answer") answerSeen = true;
      continue;
    }

    const fnName = getFunctionName(node);
    if (fnName) {
      // Collect string literals from function arguments
      const strs = collectStringLiterals(node);
      literals.push(...strs);

      // repeat(item) contributes identifier args (e.g. "item") to the path
      if (fnName === "repeat") {
        const args = getFunctionArgs(node);
        if (args) path.push(...collectIdentifiers(args));
        continue;
      }

      // first/last after "answer" → modifier
      if (answerSeen && (fnName === "first" || fnName === "last")) {
        modifier = fnName;
        continue;
      }

      // ordinal(), where(), and other functions are allowed but don't add to path
      continue;
    }

    // Non-terminal, non-function nodes are unexpected in a valid chain
    return undefined;
  }

  // Step 3: Validate path shape
  // Must contain "item" followed eventually by "answer" followed by value-like identifier(s)
  const itemIdx = path.indexOf("item");
  const answerIdx = path.indexOf("answer");
  if (itemIdx === -1 || answerIdx === -1 || answerIdx <= itemIdx) {
    return undefined;
  }

  // Must have at least one value-like identifier after answer
  const afterAnswer = path.slice(answerIdx + 1).filter((p) => p !== "answer");
  const hasValue = afterAnswer.some(
    (p) => p === "value" || (p.startsWith("value") && p.length > 5),
  );
  if (!hasValue && modifier === undefined) return undefined;

  // Must have at least one string literal (the item identifier)
  if (literals.length === 0) return undefined;

  // Use the last literal as the item identifier (handles nested .item.where(...) chains)
  const itemIdentifier = literals[literals.length - 1];

  return { itemIdentifier, modifier };
}

// --- Variable resolution ---

function extractVariableDefinitions(
  questionnaire: { item?: QuestionnaireItem[]; extension?: any[] },
): VariableDefinition[] {
  const variables: VariableDefinition[] = [];

  function walkExtensions(extensions: any[] | undefined) {
    if (!extensions) return;
    for (const ext of extensions) {
      if (
        ext.url ===
          "http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-variable" &&
        ext.valueExpression?.language === "text/fhirpath" &&
        ext.valueExpression?.name &&
        ext.valueExpression?.expression
      ) {
        variables.push({
          name: ext.valueExpression.name,
          expression: ext.valueExpression.expression,
        });
      }
    }
  }

  walkExtensions(questionnaire.extension);

  function walkItems(items: QuestionnaireItem[] | undefined) {
    if (!items) return;
    for (const item of items) {
      walkExtensions((item as any).extension);
      if (item.item) walkItems(item.item);
    }
  }

  walkItems(questionnaire.item);
  return variables;
}

function resolveVariable(
  varName: string,
  variableDefinitions: VariableDefinition[],
  questionnaireItems: QuestionnaireItemRegistry,
  labelPrefix: string,
  depth: number,
): string | undefined {
  if (depth > 3) return undefined;

  const varDef = variableDefinitions.find((v) => v.name === varName);
  if (!varDef) return undefined;

  // Try to label the variable's expression
  const result = generateLabelInternal(
    varDef.expression,
    questionnaireItems,
    variableDefinitions,
    labelPrefix,
    depth + 1,
  );

  if (result.type === "labeled") return result.label;
  return undefined;
}

// --- Core logic ---

function findAnswerFragments(
  node: PositionedNode,
  input: string,
): MatchedFragment[] {
  const fragments: MatchedFragment[] = [];

  function walk(node: PositionedNode) {
    // Try matching the whole node first
    const match = matchAnswerPattern(node);
    if (match) {
      fragments.push({
        from: node.from,
        to: node.to,
        itemIdentifier: match.itemIdentifier,
        modifier: match.modifier,
      });
      return; // Don't recurse into children of a matched node
    }

    // Recurse into children
    if (!isTerminal(node)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(node);

  // Sort by position
  fragments.sort((a, b) => a.from - b.from);
  return fragments;
}

function composeLabel(
  itemIdentifier: string,
  modifier: "first" | "last" | undefined,
  questionnaireItems: QuestionnaireItemRegistry,
  prefix: string,
): string {
  // Try as linkId first, then as item text
  const item = questionnaireItems[itemIdentifier];
  const itemText =
    item?.text ??
    Object.values(questionnaireItems).find((i) => i.text === itemIdentifier)
      ?.text;

  const modifierPrefix =
    modifier === "first"
      ? `first ${prefix}`
      : modifier === "last"
        ? `last ${prefix}`
        : prefix;

  if (itemText) {
    return `${modifierPrefix} ${itemText}`;
  } else {
    return `${modifierPrefix} [${itemIdentifier}]`;
  }
}

function generateLabelInternal(
  expression: string,
  questionnaireItems: QuestionnaireItemRegistry,
  variableDefinitions: VariableDefinition[],
  labelPrefix: string,
  depth: number,
): LabelResult {
  const trimmed = expression.trim();
  if (!trimmed) return { type: "raw", raw: expression };

  // Check for simple variable reference: %varName
  const variableMatch = trimmed.match(/^%([a-zA-Z_][a-zA-Z0-9_]*)$/);
  if (variableMatch && variableMatch[1]) {
    const varName = variableMatch[1];
    // Skip well-known variables that aren't questionnaire-defined
    if (varName !== "resource" && varName !== "context") {
      const resolved = resolveVariable(
        varName,
        variableDefinitions,
        questionnaireItems,
        labelPrefix,
        depth,
      );
      if (resolved) {
        return { type: "labeled", label: resolved, raw: expression };
      }
    }
  }

  // Parse the expression
  let tree;
  try {
    tree = parser.parse(expression);
  } catch {
    return { type: "raw", raw: expression };
  }

  const cursor = tree.cursor();
  const root = buildPositionedNode(cursor, expression);

  // Find all answer reference fragments
  const fragments = findAnswerFragments(root, expression);

  if (fragments.length === 0) {
    return { type: "raw", raw: expression };
  }

  // Check if the entire expression is a single fragment
  if (
    fragments.length === 1 &&
    fragments[0].from === 0 &&
    fragments[0].to === expression.length
  ) {
    const fragment = fragments[0];
    const label = composeLabel(
      fragment.itemIdentifier,
      fragment.modifier,
      questionnaireItems,
      labelPrefix,
    );
    return { type: "labeled", label, raw: expression };
  }

  // Build hybrid segments
  const segments: LabelSegment[] = [];
  let pos = 0;

  for (const fragment of fragments) {
    // Add text before this fragment
    if (fragment.from > pos) {
      segments.push({
        type: "text",
        value: expression.slice(pos, fragment.from),
      });
    }

    // Add the pill segment
    const label = composeLabel(
      fragment.itemIdentifier,
      fragment.modifier,
      questionnaireItems,
      labelPrefix,
    );
    segments.push({
      type: "pill",
      label,
      raw: expression.slice(fragment.from, fragment.to),
    });

    pos = fragment.to;
  }

  // Add trailing text
  if (pos < expression.length) {
    segments.push({ type: "text", value: expression.slice(pos) });
  }

  return { type: "hybrid", segments };
}

// --- Public API ---

export type GenerateLabelOptions = {
  /** Prefix before the item text. Defaults to "answer of". */
  labelPrefix?: string;
};

/**
 * Generate a human-readable label for a FHIRPath expression.
 *
 * @param expression - The raw FHIRPath expression string
 * @param questionnaire - The FHIR Questionnaire resource (must have `item` array)
 * @param options - Optional configuration
 * @returns A LabelResult describing the labeled output
 */
export function generateLabel(
  expression: string,
  questionnaire: { item: QuestionnaireItem[]; extension?: any[] },
  options?: GenerateLabelOptions,
): LabelResult {
  const labelPrefix = options?.labelPrefix ?? "answer of";
  const questionnaireItems = getItems(questionnaire);
  const variableDefinitions = extractVariableDefinitions(questionnaire);

  return generateLabelInternal(
    expression,
    questionnaireItems,
    variableDefinitions,
    labelPrefix,
    0,
  );
}
