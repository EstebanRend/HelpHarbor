import type { DraftModelOutput } from "@helpharbor/contracts";

const SOURCE = /<source marker="(\d+)"[^>]*>\n([\s\S]*?)\n<\/source>/g;

/** First sentence of a chunk as plain text: Markdown emphasis, list markers and code fences dropped. */
function firstSentence(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*`#]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain;
  return sentence.replace(/[.!?]+$/, "").slice(0, 300);
}

/**
 * The mock model's draft: the first sentence of each of the first two
 * sources, each cited with its marker. Deterministic, so evaluations and E2E
 * tests can expect exact output.
 */
export function mockDraft(input: string): DraftModelOutput {
  const sentences = [...input.matchAll(SOURCE)]
    .slice(0, 2)
    .map((match) => ({ marker: Number(match[1]), sentence: firstSentence(match[2]!) }))
    .filter((s) => s.sentence.length > 0);
  const body = ["Hello,", sentences.map((s) => `${s.sentence} [${s.marker}].`).join(" ")].join("\n\n");
  return { body, unsupportedQuestions: [] };
}
