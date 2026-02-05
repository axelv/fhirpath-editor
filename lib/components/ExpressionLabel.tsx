import { HTMLProps, ReactNode, Ref, useMemo, useRef, useState } from "react";
import { Textbox } from "@phosphor-icons/react";
import {
  arrow,
  autoUpdate,
  flip,
  FloatingArrow,
  FloatingPortal,
  offset,
  shift,
  useFloating,
  useHover,
  useInteractions,
} from "@floating-ui/react";
import type { QuestionnaireItem } from "../types/internal";
import {
  generateLabel,
  GenerateLabelOptions,
  LabelResult,
  LabelSegment,
} from "../utils/label";
import styles from "./ExpressionLabel.module.css";

// --- Pill with tooltip ---

function PillTooltip({
  content,
  children,
}: {
  content: ReactNode;
  children: (
    props: (userProps?: Record<string, unknown>) => Record<string, unknown>,
    ref: Ref<HTMLElement>,
  ) => ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const arrowRef = useRef(null);

  const { refs, floatingStyles, context } = useFloating({
    placement: "top",
    strategy: "absolute",
    whileElementsMounted: autoUpdate,
    open: isOpen,
    onOpenChange: setIsOpen,
    middleware: [
      offset(6),
      flip(),
      shift({ padding: 8 }),
      arrow({ element: arrowRef }),
    ],
  });

  const hover = useHover(context, {
    delay: { open: 300, close: 0 },
  });

  const { getReferenceProps, getFloatingProps } = useInteractions([hover]);

  return (
    <>
      {children(
        (props) =>
          getReferenceProps({
            ...props,
          } as HTMLProps<Element>),
        refs.setReference,
      )}
      {isOpen && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={{
              ...floatingStyles,
              background: "#fff",
              borderRadius: "0.375rem",
              border: "1px solid #d1d5db",
              boxShadow:
                "0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -2px rgba(0,0,0,0.05)",
              maxWidth: "30rem",
              padding: "0.375rem 0.625rem",
              fontSize: "0.75rem",
              fontFamily: "monospace",
              color: "#64748b",
              zIndex: 20,
            }}
            {...getFloatingProps()}
          >
            <FloatingArrow
              ref={arrowRef}
              context={context}
              strokeWidth={1}
              height={6}
              width={10}
              fill="#fff"
              stroke="#d1d5db"
            />
            {content}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}

function Pill({ label, raw }: { label: string; raw: string }) {
  return (
    <PillTooltip content={raw}>
      {(props, ref) => (
        <span
          ref={ref as Ref<HTMLSpanElement>}
          {...(props() as Record<string, unknown>)}
          className={styles.pill}
        >
          <Textbox size={14} className={styles.pillIcon} />
          <span className={styles.pillLabel}>{label}</span>
        </span>
      )}
    </PillTooltip>
  );
}

// --- Segment renderer ---

function Segment({ segment }: { segment: LabelSegment }) {
  if (segment.type === "pill") {
    return <Pill label={segment.label} raw={segment.raw} />;
  }
  return <span className={styles.text}>{segment.value}</span>;
}

// --- Main component ---

export type ExpressionLabelProps = {
  /** The raw FHIRPath expression string */
  expression: string;
  /** The FHIR Questionnaire resource */
  questionnaire: { item: QuestionnaireItem[]; extension?: any[] };
  /** Optional label generation options */
  options?: GenerateLabelOptions;
  /** Additional className for the container */
  className?: string;
};

/**
 * Renders a human-readable label for a FHIRPath expression.
 *
 * When the expression matches a known answer-reference pattern,
 * it renders as a styled pill (e.g., "answer of Weight (kg)").
 *
 * For compound expressions, recognized sub-expressions become pills
 * while the rest stays as raw text (hybrid mode).
 *
 * Falls back to displaying the raw expression when no pattern matches.
 */
function ExpressionLabel({
  expression,
  questionnaire,
  options,
  className,
}: ExpressionLabelProps) {
  const result: LabelResult = useMemo(
    () => generateLabel(expression, questionnaire, options),
    [expression, questionnaire, options],
  );

  const containerClass = className
    ? `${styles.container} ${className}`
    : styles.container;

  switch (result.type) {
    case "labeled":
      return (
        <span className={containerClass}>
          <Pill label={result.label} raw={result.raw} />
        </span>
      );

    case "hybrid":
      return (
        <span className={containerClass}>
          {result.segments.map((segment, i) => (
            <Segment key={i} segment={segment} />
          ))}
        </span>
      );

    case "raw":
      return (
        <span className={containerClass}>
          <span className={styles.fallback}>{result.raw}</span>
        </span>
      );
  }
}

export default ExpressionLabel;
