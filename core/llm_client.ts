import { readFile } from "node:fs/promises";
import { Ajv2020 } from "ajv/dist/2020.js";

const endpoints = {
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions"
};
const promptFile = "prompts/system_strategist.md";
const maxGenerationMs = 25_000;
const ajv = new Ajv2020({ ownProperties: true });

export const PROMPT_VERSION = "EST-P2";

export interface ValidationIssue {
  field: string;
  unexpectedIds?: string[];
  duplicateIds?: string[];
}

export class LlmError extends Error {
  constructor(
    readonly code: "LLM_ERROR" | "TIMEOUT",
    message: string,
    readonly retryable: boolean,
    readonly repairable = false,
    readonly issue?: ValidationIssue
  ) {
    super(message);
  }
}

export function llmTimeoutMs(): number {
  const timeout = Number(process.env.LLM_TIMEOUT_MS ?? maxGenerationMs);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new LlmError("LLM_ERROR", "LLM_TIMEOUT_MS debe ser un entero positivo.", false);
  }
  return Math.min(timeout, maxGenerationMs);
}

export function configuredModel(): string | null {
  if ((process.env.LLM_PROVIDER?.trim().toLowerCase() || "openrouter") === "openrouter") {
    return process.env.OPENROUTER_MODEL?.trim() || process.env.LLM_MODEL?.trim() || null;
  }
  return process.env.LLM_MODEL?.trim() || null;
}

// tsc deja la plantilla en la raíz del proyecto.
async function readPrompt(): Promise<string> {
  try {
    return await readFile(new URL(`../${promptFile}`, import.meta.url), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readFile(new URL(`../../${promptFile}`, import.meta.url), "utf8");
  }
}

function invalidOutput(field = "choices[0].message.content"): LlmError {
  return new LlmError("LLM_ERROR", `El modelo no devolvió el JSON estratégico requerido en ${field}.`, true, true, { field });
}

function providerError(status: number): LlmError {
  return new LlmError("LLM_ERROR", `El proveedor LLM devolvió HTTP ${status}.`,
    status === 408 || status === 409 || status === 429 || status >= 500);
}

export async function createStructuredClient<T>(schema: object, providerSchema = schema) {
  const provider = process.env.LLM_PROVIDER?.trim().toLowerCase() || "openrouter";
  if (provider !== "openrouter" && provider !== "openai") {
    throw new LlmError("LLM_ERROR", "LLM_PROVIDER debe ser openrouter u openai.", false);
  }
  const model = configuredModel();
  const key = (provider === "openrouter" && process.env.OPENROUTER_API_KEY?.trim()) || process.env.LLM_API_KEY?.trim();
  if (!key || !model) {
    throw new LlmError("LLM_ERROR", "Faltan la clave o el modelo del proveedor configurado.", false);
  }
  const signal = AbortSignal.timeout(llmTimeoutMs());
  const validate = ajv.compile<T>(schema);
  let system: string;
  try {
    system = await readPrompt();
  } catch {
    throw new LlmError("LLM_ERROR", "No se pudo leer la plantilla del estratega.", false);
  }

  return async (userData: object, captureId: (id: string) => void): Promise<T> => {
    try {
      signal.throwIfAborted();
      const response = await fetch(endpoints[provider], {
        method: "POST",
        redirect: "error",
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: JSON.stringify(userData) }
          ],
          response_format: { type: "json_schema", json_schema: { name: "ag_est", strict: true, schema: providerSchema } },
          ...(provider === "openrouter" ? { provider: { require_parameters: true } } : {})
        }),
        signal
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw providerError(response.status);
      }
      const body = await response.text();
      signal.throwIfAborted();
      try {
        const payload = JSON.parse(body);
        if (typeof payload?.id === "string" && /^[\w-]{1,120}$/u.test(payload.id)) captureId(payload.id);
        if (typeof payload?.error?.code === "number") throw providerError(payload.error.code);
        const choice = payload?.choices?.[0];
        if (choice?.finish_reason !== "stop" || choice.message?.refusal ||
            typeof choice.message?.content !== "string") throw invalidOutput();
        const output: unknown = JSON.parse(choice.message.content);
        if (!validate(output)) throw invalidOutput(validate.errors?.[0]?.instancePath || "output");
        return output;
      } catch (error) {
        throw error instanceof LlmError ? error : invalidOutput();
      }
    } catch (error) {
      if (signal.aborted) throw new LlmError("TIMEOUT", "Se agotó el plazo de generación.", true);
      if (error instanceof LlmError) throw error;
      throw new LlmError("LLM_ERROR", "No se pudo obtener una respuesta del proveedor LLM.", true);
    }
  };
}
