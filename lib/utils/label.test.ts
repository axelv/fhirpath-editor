import { describe, expect, test } from "vitest";
import { generateLabel, LabelResult } from "./label";
import type { QuestionnaireItem } from "../types/internal";

// --- Test Questionnaire ---

const questionnaire: { item: QuestionnaireItem[]; extension?: any[] } = {
  item: [
    {
      linkId: "chief-complaint",
      text: "Chief complaint",
      type: "string",
    },
    {
      linkId: "vitals",
      text: "Vital signs",
      type: "group",
      item: [
        {
          linkId: "weight",
          text: "Weight (kg)",
          type: "decimal",
        },
        {
          linkId: "height",
          text: "Height (cm)",
          type: "decimal",
        },
        {
          linkId: "bp-systolic",
          text: "Systolic blood pressure",
          type: "decimal",
        },
      ],
    },
    {
      linkId: "dob",
      text: "Date of birth",
      type: "date",
    },
    {
      linkId: "allergy",
      text: "Allergy",
      type: "string",
      repeats: true,
    },
    {
      linkId: "medication",
      text: "Current medication",
      type: "choice",
    },
    {
      linkId: "no-text-item",
      type: "string",
    },
  ],
};

// --- Helper ---

function expectLabeled(result: LabelResult, expectedLabel: string) {
  expect(result.type).toBe("labeled");
  if (result.type === "labeled") {
    expect(result.label).toBe(expectedLabel);
  }
}

function expectRaw(result: LabelResult) {
  expect(result.type).toBe("raw");
}

function expectHybrid(result: LabelResult, pillCount: number) {
  expect(result.type).toBe("hybrid");
  if (result.type === "hybrid") {
    const pills = result.segments.filter((s) => s.type === "pill");
    expect(pills.length).toBe(pillCount);
  }
}

// --- Tests ---

describe("generateLabel", () => {
  describe("direct answer reference", () => {
    test("simple %resource.item.where(linkId='...').answer.value", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'chief-complaint').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Chief complaint");
    });

    test("using repeat(item)", () => {
      const result = generateLabel(
        "%resource.repeat(item).where(linkId = 'weight').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Weight (kg)");
    });
  });

  describe("nested item reference", () => {
    test("%resource.item.where(linkId='vitals').item.where(linkId='bp-systolic').answer.value", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'vitals').item.where(linkId = 'bp-systolic').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Systolic blood pressure");
    });

    test("deeply nested uses the last linkId for label", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'vitals').item.where(linkId = 'weight').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Weight (kg)");
    });
  });

  describe("value type suffix", () => {
    test(".answer.valueDate", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'dob').answer.valueDate",
        questionnaire,
      );
      expectLabeled(result, "answer of Date of birth");
    });

    test(".answer.valueString", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'chief-complaint').answer.valueString",
        questionnaire,
      );
      expectLabeled(result, "answer of Chief complaint");
    });
  });

  describe(".first() and .last() modifiers", () => {
    test(".answer.first().value", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'allergy').answer.first().value",
        questionnaire,
      );
      expectLabeled(result, "first answer of Allergy");
    });

    test(".answer.last().value", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'allergy').answer.last().value",
        questionnaire,
      );
      expectLabeled(result, "last answer of Allergy");
    });
  });

  describe("choice type with .value.value", () => {
    test(".answer.value.value (double value for choice)", () => {
      const result = generateLabel(
        "%resource.repeat(item).where(linkId = 'medication').answer.value.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Current medication");
    });
  });

  describe("ordinal()", () => {
    test(".answer.value.ordinal()", () => {
      const result = generateLabel(
        "%resource.repeat(item).where(linkId = 'medication').answer.value.ordinal()",
        questionnaire,
      );
      expectLabeled(result, "answer of Current medication");
    });
  });

  describe("edge cases", () => {
    test("linkId not found in questionnaire → raw", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'unknown-id').answer.value",
        questionnaire,
      );
      // Should still label but with linkId as fallback
      expectLabeled(result, "answer of [unknown-id]");
    });

    test("item with no text → falls back to [linkId]", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'no-text-item').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of [no-text-item]");
    });

    test("empty expression → raw", () => {
      const result = generateLabel("", questionnaire);
      expectRaw(result);
    });

    test("whitespace-only expression → raw", () => {
      const result = generateLabel("   ", questionnaire);
      expectRaw(result);
    });

    test("unrecognized expression → raw", () => {
      const result = generateLabel("Patient.name.given", questionnaire);
      expectRaw(result);
    });

    test("expression with %context → raw", () => {
      const result = generateLabel(
        "%context.item.where(linkId = 'weight').answer.value",
        questionnaire,
      );
      expectRaw(result);
    });
  });

  describe("hybrid / compound expressions", () => {
    test("arithmetic expression with two answer refs", () => {
      const expression =
        "%resource.item.where(linkId = 'vitals').item.where(linkId = 'weight').answer.value / %resource.item.where(linkId = 'vitals').item.where(linkId = 'height').answer.value";
      const result = generateLabel(expression, questionnaire);
      expectHybrid(result, 2);

      if (result.type === "hybrid") {
        const pills = result.segments.filter((s) => s.type === "pill");
        expect(pills[0].type === "pill" && pills[0].label).toBe(
          "answer of Weight (kg)",
        );
        expect(pills[1].type === "pill" && pills[1].label).toBe(
          "answer of Height (cm)",
        );

        // The divider should be in a text segment
        const texts = result.segments.filter((s) => s.type === "text");
        expect(texts.some((t) => t.type === "text" && t.value.includes("/"))).toBe(
          true,
        );
      }
    });

    test("expression with one answer ref and arithmetic", () => {
      const expression =
        "%resource.item.where(linkId = 'weight').answer.value * 2.2";
      const result = generateLabel(expression, questionnaire);
      expectHybrid(result, 1);

      if (result.type === "hybrid") {
        const pill = result.segments.find((s) => s.type === "pill");
        expect(pill?.type === "pill" && pill.label).toBe(
          "answer of Weight (kg)",
        );
      }
    });
  });

  describe("variable resolution", () => {
    test("resolves %variable defined on questionnaire", () => {
      const qWithVar = {
        ...questionnaire,
        extension: [
          {
            url: "http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-variable",
            valueExpression: {
              name: "patientWeight",
              language: "text/fhirpath",
              expression:
                "%resource.item.where(linkId = 'weight').answer.value",
            },
          },
        ],
      };

      const result = generateLabel("%patientWeight", qWithVar);
      expectLabeled(result, "answer of Weight (kg)");
    });

    test("unresolvable variable → raw", () => {
      const result = generateLabel("%someUnknownVar", questionnaire);
      expectRaw(result);
    });

    test("variable referencing non-answer expression → raw", () => {
      const qWithVar = {
        ...questionnaire,
        extension: [
          {
            url: "http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-variable",
            valueExpression: {
              name: "patientName",
              language: "text/fhirpath",
              expression: "Patient.name.given.first()",
            },
          },
        ],
      };

      const result = generateLabel("%patientName", qWithVar);
      expectRaw(result);
    });

    test("%resource is not resolved as a variable", () => {
      const result = generateLabel("%resource", questionnaire);
      expectRaw(result);
    });
  });

  describe("where(text='...') patterns", () => {
    test("simple text-based filter", () => {
      const result = generateLabel(
        "%resource.item.where(text = 'Weight (kg)').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Weight (kg)");
    });

    test("text-based filter with repeat(item)", () => {
      const result = generateLabel(
        "%resource.repeat(item).where(text = 'Weight (kg)').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of Weight (kg)");
    });

    test("text not found in questionnaire → shows text in brackets", () => {
      const result = generateLabel(
        "%resource.item.where(text = 'Unknown question').answer.value",
        questionnaire,
      );
      expectLabeled(result, "answer of [Unknown question]");
    });

    test("hybrid expression mixing text-based filter with arithmetic", () => {
      const expression =
        "%resource.repeat(item).where(text = 'Weight (kg)').answer.value * 2.2";
      const result = generateLabel(expression, questionnaire);
      expectHybrid(result, 1);

      if (result.type === "hybrid") {
        const pill = result.segments.find((s) => s.type === "pill");
        expect(pill?.type === "pill" && pill.label).toBe(
          "answer of Weight (kg)",
        );
      }
    });
  });

  describe("custom label prefix", () => {
    test("custom prefix is used", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'weight').answer.value",
        questionnaire,
        { labelPrefix: "antwoord van" },
      );
      expectLabeled(result, "antwoord van Weight (kg)");
    });

    test("custom prefix with .first()", () => {
      const result = generateLabel(
        "%resource.item.where(linkId = 'allergy').answer.first().value",
        questionnaire,
        { labelPrefix: "antwoord van" },
      );
      expectLabeled(result, "first antwoord van Allergy");
    });
  });
});
