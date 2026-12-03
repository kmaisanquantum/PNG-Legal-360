import { config } from "../config";
import { HttpError } from "../errors";

export const AI_DRAFT_LABEL = "Draft for review by a qualified legal professional";

export interface AiSource {
  id: string;
  type: "document" | "casefile" | "note" | "time" | "matter";
  name: string;
  excerpt: string;
  date?: string;
}

export interface AiRequest {
  kind: string;
  prompt: string;
  system?: string;
  sources: AiSource[];
}

export interface AiResult {
  output: string;
  model: string;
  provider: string;
}

export interface AiProvider {
  name: string;
  complete(request: AiRequest): Promise<AiResult>;
}

function citationBlock(sources: AiSource[]): string {
  if (sources.length === 0) return "";
  return sources.map((s) => `- [${s.type}:${s.name}] ${s.excerpt.slice(0, 400)}`).join("\n");
}

/** Deterministic test-only provider. It cites only retrieved matter sources. */
class TestProvider implements AiProvider {
  name = "test";

  async complete(request: AiRequest): Promise<AiResult> {
    const citations = citationBlock(request.sources);
    const refs = request.sources.map((s) => `[${s.type}:${s.name}]`).join(", ");
    let body: string;
    switch (request.kind) {
      case "SUMMARY":
        body = `Summary of the matter record based only on the retrieved documents.\n\n${citations}\n\nKey points are limited to the cited material. No external authorities are asserted.`;
        break;
      case "CHRONOLOGY":
        body = `Chronology extracted from the matter file.\n\n${request.sources
          .map((s) => `${s.date ?? "Undated"} — ${s.name}: ${s.excerpt.slice(0, 200)} [${s.type}:${s.name}]`)
          .join("\n")}`;
        break;
      case "CLASSIFY":
        body = `Suggested classification: ${request.prompt || "general legal matter"}.\n\nBasis: ${refs || "no documents supplied"}.`;
        break;
      case "DRAFT":
        body = `Drafting assistance for: ${request.prompt}\n\nBased on the matter file:\n${citations}\n\nThis draft does not introduce legal authorities that are absent from the cited documents.`;
        break;
      case "SEARCH":
        body = `Search results from the matter file:\n\n${citations || "No matching documents."}`;
        break;
      default:
        body = `Analysis based on the matter file.\n\n${citations || "No source documents were supplied."}`;
    }
    return {
      output: `${AI_DRAFT_LABEL}.\n\n${body}`,
      model: "test-legal-1",
      provider: "test",
    };
  }
}

class OpenAiProvider implements AiProvider {
  name = "openai";

  async complete(request: AiRequest): Promise<AiResult> {
    if (!config.ai.apiKey) throw new HttpError(503, "AI provider is not configured");
    const system = [
      "You are a legal drafting assistant for a Papua New Guinea law firm.",
      "You must cite only the supplied matter documents using their bracketed names.",
      "Never invent statutes, cases, or legal authorities. If the file does not support a statement, say so.",
      `Every output must begin with: ${AI_DRAFT_LABEL}.`,
      request.system ?? "",
    ]
      .filter(Boolean)
      .join(" ");
    const user = `${request.prompt}\n\nMATTER DOCUMENTS:\n${citationBlock(request.sources)}`;

    const response = await fetch(`${config.ai.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.ai.apiKey}`,
      },
      body: JSON.stringify({
        model: config.ai.model,
        max_tokens: config.ai.maxOutputTokens,
        temperature: 0.2,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!response.ok) throw new HttpError(502, "AI provider request failed");
    const data = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const output = data.choices?.[0]?.message?.content;
    if (!output) throw new HttpError(502, "AI provider returned no content");
    return { output, model: config.ai.model, provider: "openai" };
  }
}

export function getAiProvider(): AiProvider {
  if (config.ai.provider === "openai") return new OpenAiProvider();
  if (config.nodeEnv === "test" && config.ai.provider === "test") return new TestProvider();
  throw new HttpError(503, "AI provider is not configured");
}
