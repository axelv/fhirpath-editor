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
  linkId: string;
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

/**
 * Tries to match an answer reference pattern in a positioned AST node.
 * Returns the linkId and optional modifier if matched.
 *
 * Recognized patterns:
 *   %resource.item.where(linkId='<id>').answer.value
 *   %resource.item.where(linkId='<id>').item.where(linkId='<id>').answer.value
 *   %resource.repeat(item).where(linkId='<id>').answer.value
 *   ...with optional .first() / .last() before .value
 *   ...with optional value type suffix like .valueDate
 */
function matchAnswerPattern(
  node: PositionedNode,
): { linkId: string; modifier?: "first" | "last" } | undefined {
  // We need to collect the chain of invocations
  const chain = flattenInvocationChain(node);
  if (!chain) return undefined;

  // Chain should look like:
  // [%resource, item | repeat(item), where(linkId='...'), (item, where(linkId='...'))*, answer, (first()|last())?, value*]

  let i = 0;

  // Step 1: Must start with %resource
  if (!isExternalConstant(chain[i], "resource")) return undefined;
  i++;

  // Step 2: item or repeat(item) traversal
  if (isIdentifier(chain[i], "item")) {
    i++;
  } else if (isFunction(chain[i], "repeat", "item")) {
    i++;
  } else {
    return undefined;
  }

  // Step 3: where(linkId='...') - extract linkId, possibly nested
  let linkId: string | undefined;
  while (i < chain.length) {
    const whereLinkId = extractWhereLinkId(chain[i]);
    if (whereLinkId !== undefined) {
      linkId = whereLinkId;
      i++;
      // Check for nested .item.where(linkId='...')
      if (isIdentifier(chain[i], "item")) {
        i++;
        continue;
      }
      break;
    }
    break;
  }

  if (linkId === undefined) return undefined;

  // Step 4: .answer
  if (!isIdentifier(chain[i], "answer")) return undefined;
  i++;

  // Step 5: optional .first() or .last()
  let modifier: "first" | "last" | undefined;
  if (isFunction(chain[i], "first")) {
    modifier = "first";
    i++;
  } else if (isFunction(chain[i], "last")) {
    modifier = "last";
    i++;
  }

  // Step 6: .value or .value<Type> (at least one value-like identifier must follow)
  if (!isValueIdentifier(chain[i])) return undefined;
  i++;

  // optional second .value (for choice types: .value.value)
  if (isValueIdentifier(chain[i])) {
    i++;
  }

  // optional .ordinal()
  if (isFunction(chain[i], "ordinal")) {
    i++;
  }

  // Must have consumed everything
  if (i !== chain.length) return undefined;

  return { linkId, modifier };
}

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

function isExternalConstant(
  node: PositionedNode | undefined,
  name: string,
): boolean {
  if (!node || node.type !== "ExternalConstant" || isTerminal(node))
    return false;
  return (
    node.children.length === 1 &&
    isTerminal(node.children[0]) &&
    node.children[0].value === name
  );
}

function isIdentifier(
  node: PositionedNode | undefined,
  name: string,
): boolean {
  if (!node) return false;
  return node.type === "Identifier" && isTerminal(node) && node.value === name;
}

function isValueIdentifier(node: PositionedNode | undefined): boolean {
  if (!node) return false;
  if (node.type !== "Identifier" || !isTerminal(node)) return false;
  return (
    node.value === "value" ||
    (node.value.startsWith("value") && node.value.length > 5)
  ); // valueDate, valueString, etc.
}

function isFunction(
  node: PositionedNode | undefined,
  name: string,
  argValue?: string,
): boolean {
  if (!node || node.type !== "Function" || isTerminal(node)) return false;
  const nameNode = node.children[0];
  if (!nameNode || !isTerminal(nameNode) || nameNode.value !== name)
    return false;
  if (argValue !== undefined) {
    const paramList = node.children[1];
    if (
      !paramList ||
      paramList.type !== "ParamList" ||
      isTerminal(paramList)
    )
      return false;
    return (
      paramList.children.length === 1 &&
      isTerminal(paramList.children[0]) &&
      paramList.children[0].value === argValue
    );
  }
  // No arg requirement (e.g., .first(), .last())
  return true;
}

function extractWhereLinkId(node: PositionedNode | undefined): string | undefined {
  if (!node || node.type !== "Function" || isTerminal(node)) return undefined;
  const nameNode = node.children[0];
  if (!nameNode || !isTerminal(nameNode) || nameNode.value !== "where")
    return undefined;

  const paramList = node.children[1];
  if (
    !paramList ||
    paramList.type !== "ParamList" ||
    isTerminal(paramList)
  )
    return undefined;

  if (paramList.children.length !== 1) return undefined;

  const equalityExpr = paramList.children[0];
  if (
    !equalityExpr ||
    equalityExpr.type !== "EqualityExpression" ||
    isTerminal(equalityExpr)
  )
    return undefined;

  if (equalityExpr.children.length !== 3) return undefined;

  const [left, op, right] = equalityExpr.children;
  if (
    !isIdentifier(left, "linkId") ||
    !isTerminal(op) ||
    op.value !== "="
  )
    return undefined;

  // right should be a Literal > String
  if (!right || right.type !== "Literal" || isTerminal(right)) return undefined;
  if (right.children.length !== 1) return undefined;
  const strNode = right.children[0];
  if (!strNode || strNode.type !== "String" || !isTerminal(strNode))
    return undefined;

  // Remove surrounding quotes
  return strNode.value.slice(1, -1);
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
        linkId: match.linkId,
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
  linkId: string,
  modifier: "first" | "last" | undefined,
  questionnaireItems: QuestionnaireItemRegistry,
  prefix: string,
): string {
  const itemText = questionnaireItems[linkId]?.text;

  const modifierPrefix =
    modifier === "first"
      ? `first ${prefix}`
      : modifier === "last"
        ? `last ${prefix}`
        : prefix;

  if (itemText) {
    return `${modifierPrefix} ${itemText}`;
  } else {
    return `${modifierPrefix} [${linkId}]`;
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
      fragment.linkId,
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
      fragment.linkId,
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
