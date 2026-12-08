import { readFile } from "node:fs/promises";
import { Ajv2020 } from "ajv/dist/2020.js";

const endpoints = {
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions"
};
const promptFile = "prompts/system_strategist.md";
const defaultTimeout = 25_000;
const ajv = new Ajv2020({ ownProperties: true });

export const PROMPT_VERSION = "EST-P1";

export class LlmError extends Error {
  constructor(
    readonly code: "LLM_ERROR" | "TIMEOUT",
    message: string,
    readonly retryable: boolean,
    readonly repairable = false
  ) {
    super(message);
  }
}

export function llmTimeoutMs(): number {
  const timeout = Number(process.env.LLM_TIMEOUT_MS ?? defaultTimeout);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300_000) {
    throw new LlmError("LLM_ERROR", "LLM_TIMEOUT_MS debe ser un entero entre 1 y 300000.", false);
  }
  return timeout;
}

export function configuredModel(): string | null {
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

function invalidOutput(): LlmError {
  return new LlmError("LLM_ERROR", "El modelo no devolvió el JSON estratégico requerido.", true, true);
}

function providerError(status: number): LlmError {
  return new LlmError("LLM_ERROR", `El proveedor LLM devolvió HTTP ${status}.`,
    status === 408 || status === 409 || status === 429 || status >= 500);
}

export async function createStructuredClient<T>(schema: object) {
  const provider = process.env.LLM_PROVIDER?.trim().toLowerCase() || "openrouter";
  if (provider !== "openrouter" && provider !== "openai") {
    throw new LlmError("LLM_ERROR", "LLM_PROVIDER debe ser openrouter u openai.", false);
  }
  const model = configuredModel();
  const key = process.env.LLM_API_KEY?.trim();
  if (!key || !model) {
    throw new LlmError("LLM_ERROR", "Configura LLM_API_KEY y LLM_MODEL.", false);
  }
  const signal = AbortSignal.timeout(llmTimeoutMs());
  const validate = ajv.compile<T>(schema);
  let system: string;
  try {
    system = await readPrompt();
  } catch {
    throw new LlmError("LLM_ERROR", "No se pudo leer la plantilla del estratega.", false);
  }

  return async (userData: object): Promise<T> => {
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
          response_format: { type: "json_schema", json_schema: { name: "ag_est", strict: true, schema } },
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
        if (typeof payload?.error?.code === "number") throw providerError(payload.error.code);
        const choice = payload?.choices?.[0];
        if (choice?.finish_reason !== "stop" || choice.message?.refusal ||
            typeof choice.message?.content !== "string") throw invalidOutput();
        const output: unknown = JSON.parse(choice.message.content);
        if (!validate(output)) throw invalidOutput();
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
