import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { validateRequestEnvelope, validateResponseEnvelope } from "../contracts/validate.js";
import type { ContractError, ResponseEnvelope } from "../contracts/models.js";

const port = Number(process.env.PORT || 3000);
const healthPaths = new Set(["/health", "/webhook/ag-est/health"]);
const invokePaths = new Set(["/invoke", "/webhook/ag-est/invoke"]);

function timestamp(): string {
  const local = new Date(Date.now() - 4 * 60 * 60 * 1000);
  return local.toISOString().replace("Z", "-04:00");
}

function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function correlation(body: unknown): string {
  if (body && typeof body === "object" && "execution_id" in body &&
      typeof body.execution_id === "string" && body.execution_id.trim()) {
    return body.execution_id;
  }
  return "EST-INVALID-" + randomUUID();
}

async function invoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const startedAt = timestamp();
  let body: unknown;
  let error: ContractError;
  let warnings: string[] = [];
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (validateRequestEnvelope(body)) {
      error = { code: "DATA_NOT_FOUND", message: "Implementación de estrategia pendiente en Fase 0.", retryable: false };
      warnings = ["Stub de Fase 0. Entrada válida."];
    } else {
      const first = validateRequestEnvelope.errors?.[0];
      const message = first ? (first.instancePath || "/") + " " + first.message : "Sobre inválido.";
      error = { code: "INVALID_INPUT", message, retryable: false };
    }
  } catch {
    error = { code: "INVALID_INPUT", message: "El cuerpo debe contener JSON UTF-8 válido.", retryable: false };
  }

  const result: ResponseEnvelope = {
    contract_version: "1.0", execution_id: correlation(body), agent_id: "AG-EST",
    status: "failed", output: null, data_sources: [], warnings, error,
    started_at: startedAt, finished_at: timestamp()
  };
  if (!validateResponseEnvelope(result)) throw new Error("Sobre de salida incompatible con v1.0");
  send(res, 200, result);
}

const server = createServer((req, res) => {
  const path = req.url?.split("?")[0] ?? "";
  if (req.method === "GET" && healthPaths.has(path)) {
    send(res, 200, { status: "ok", agent_id: "AG-EST", contract_version: "1.0" });
  } else if (req.method === "POST" && invokePaths.has(path)) {
    void invoke(req, res).catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : "Fallo interno de transporte");
      res.destroy();
    });
  } else {
    send(res, 404, { message: "Ruta desconocida." });
  }
});
server.listen(port, () => {
  const address = server.address();
  console.log("AG-EST escuchando en el puerto", typeof address === "object" && address ? address.port : port);
});
