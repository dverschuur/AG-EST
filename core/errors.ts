import type { ContractError } from "../contracts/models.js";

type Dependency = "repository" | "strategist";
type ErrorCode = ContractError["code"];

const messages: Record<ErrorCode, string> = {
  INVALID_INPUT: "La entrada no cumple el contrato de AG-EST.",
  DATA_NOT_FOUND: "No se encontró un antecedente o una configuración necesaria para la ejecución.",
  TIMEOUT: "Se agotó el plazo de la ejecución.",
  LLM_ERROR: "No se pudo obtener un resultado estratégico válido.",
  EXTERNAL_API_ERROR: "No se pudo completar la operación con una dependencia de AG-EST."
};

const timeouts = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "57014"]);
const transient = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE",
  "UND_ERR_SOCKET", "40001", "40P01", "55P03", "53300", "57P01", "57P02", "57P03"]);

export class ExecutionFailure extends Error {
  readonly contractError: ContractError;

  constructor(readonly code: ErrorCode, readonly retryable: boolean) {
    super(messages[code]);
    this.contractError = { code, message: this.message, retryable };
  }
}

function errorDetails(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

export function dependencyFailure(error: unknown, dependency: Dependency): ExecutionFailure {
  if (error instanceof ExecutionFailure) return error;

  const details = errorDetails(error);
  const cause = errorDetails(details.cause);
  const rawCode = details.code ?? cause.code;
  const code = typeof rawCode === "string" ? rawCode : "";
  const status = details.status ?? details.statusCode ?? errorDetails(details.response).status;
  const message = typeof details.message === "string" ? details.message : "";

  switch (code) {
    case "INVALID_INPUT":
    case "DATA_NOT_FOUND":
      return new ExecutionFailure(code, false);
    case "TIMEOUT":
      return new ExecutionFailure(code, true);
    case "LLM_ERROR":
    case "EXTERNAL_API_ERROR":
      if (typeof details.retryable === "boolean") return new ExecutionFailure(code, details.retryable);
  }

  if (timeouts.has(code) || details.name === "TimeoutError" || status === 408 || status === 504 ||
      (dependency === "repository" && /^(Venció la reserva\b|timeout exceeded when trying to connect|Connection terminated due to connection timeout)/.test(message))) {
    return new ExecutionFailure("TIMEOUT", true);
  }

  // El repositorio todavía señala la ausencia de rúbrica con un Error sin código.
  if (dependency === "repository" && message.startsWith("Rúbrica no disponible:")) {
    return new ExecutionFailure("DATA_NOT_FOUND", false);
  }

  const retryable = transient.has(code) || code === "ENOTFOUND" || /^0800[01367]$/.test(code) || status === 429 ||
    (typeof status === "number" && status >= 500 && status < 600) ||
    (dependency === "repository" && message === "Connection terminated unexpectedly");
  if (code === "LLM_ERROR" || code === "EXTERNAL_API_ERROR") return new ExecutionFailure(code, retryable);
  return new ExecutionFailure(dependency === "strategist" ? "LLM_ERROR" : "EXTERNAL_API_ERROR", retryable);
}
