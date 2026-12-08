import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import type { ContractError, RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { validateRequestEnvelope, validateResponseEnvelope } from "../contracts/validate.js";
import { defaultDependencies, type HttpDependencies, type StrategyResult } from "./dependencies.js";
import { dependencyFailure, ExecutionFailure } from "./errors.js";

const healthPaths = new Set(["/health", "/webhook/ag-est/health"]);
const invokePaths = new Set(["/invoke", "/webhook/ag-est/invoke"]);

function timestamp(earliest = 0): string {
  const instant = Math.max(Date.now(), earliest);
  return new Date(instant - 4 * 60 * 60 * 1000).toISOString().replace("Z", "-04:00");
}

function send(res: ServerResponse, status: number, json: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(json);
}

function correlation(body: unknown): string | undefined {
  if (body && typeof body === "object" && "execution_id" in body &&
      typeof body.execution_id === "string" && /\S/.test(body.execution_id)) {
    return body.execution_id;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function checkInput(body: unknown): { request: RequestEnvelope } | { message: string } {
  if (!validateRequestEnvelope(body)) {
    const first = validateRequestEnvelope.errors?.[0];
    return { message: first ? `${first.instancePath || "/"} ${first.message}` : "Sobre inválido." };
  }

  const { business_profile_id, facts } = body.input.context_pack;
  if (business_profile_id !== undefined && business_profile_id !== body.business_profile_id) {
    return { message: "El perfil de context_pack debe coincidir con el perfil del sobre." };
  }
  if (new Set(facts.map(({ id }) => id)).size !== facts.length) {
    return { message: "Los identificadores de hechos de context_pack deben ser únicos." };
  }
  return { request: body };
}

function failure(executionId: string, startedAt: string,
    error: ContractError): Extract<ResponseEnvelope, { status: "failed" }> {
  return {
    contract_version: "1.0", agent_id: "AG-EST", execution_id: executionId,
    status: "failed", output: null, data_sources: [], warnings: [], error,
    started_at: startedAt, finished_at: timestamp(Date.parse(startedAt))
  };
}

function prepareEnvelope(value: unknown, executionId: string, invalid: ExecutionFailure) {
  let json: string;
  let response: unknown;
  try {
    json = JSON.stringify(value);
    response = JSON.parse(json);
  } catch {
    throw invalid;
  }
  if (!validateResponseEnvelope(response) || response.execution_id !== executionId ||
      Date.parse(response.finished_at) < Date.parse(response.started_at)) throw invalid;

  return { response, json };
}

function sendFailure(res: ServerResponse, executionId: string, startedAt: string, error: ContractError): void {
  const value = failure(executionId, startedAt, error);
  // Este sobre se construye únicamente con la correlación y las constantes del transporte.
  if (validateResponseEnvelope(value)) send(res, 200, JSON.stringify(value));
}

async function runExecution(request: RequestEnvelope, deps: HttpDependencies): Promise<string> {
  const { execution_id: executionId } = request;
  const invalidRepositoryResponse = new ExecutionFailure("EXTERNAL_API_ERROR", false);
  const repository = await deps.loadRepository();
  const reservation = await repository.beginExecution(request);
  if (reservation.kind === "reply") {
    return prepareEnvelope(reservation.response, executionId, invalidRepositoryResponse).json;
  }

  const { trace } = reservation;
  if (!Number.isFinite(Date.parse(trace.started_at))) throw invalidRepositoryResponse;

  const getActiveRubric = async () => {
    try {
      return await repository.getActiveRubric(trace.rubrica_id ?? undefined);
    } catch (error) {
      throw dependencyFailure(error, "repository");
    }
  };

  let prepared: ReturnType<typeof prepareEnvelope>;
  let evaluations: StrategyResult["evaluaciones"] = [];
  let corrections: StrategyResult["correcciones"] = [];
  try {
    const result = await deps.executeStrategist(request, {
      trace, getActiveRubric, evaluateIdea: repository.evaluateIdea.bind(repository), history: repository
    });
    const invalidStrategistResponse = new ExecutionFailure("LLM_ERROR", true);
    prepared = prepareEnvelope(result.response, executionId, invalidStrategistResponse);
    if (prepared.response.started_at !== trace.started_at || !Array.isArray(result.evaluaciones) ||
        !Array.isArray(result.correcciones)) throw invalidStrategistResponse;
    evaluations = result.evaluaciones;
    corrections = result.correcciones;
  } catch (error) {
    const { contractError } = dependencyFailure(error, "strategist");
    console.error("AG-EST", { execution_id: executionId, code: contractError.code });
    prepared = prepareEnvelope(failure(executionId, trace.started_at, contractError), executionId,
      invalidRepositoryResponse);
  }

  const { response, json } = prepared;
  await repository.saveExecutionTrace({
    ...trace,
    estado: response.status,
    finished_at: response.finished_at,
    output_generado: response,
    fuentes_consultadas: response.data_sources,
    evaluaciones: evaluations,
    correcciones: corrections
  });
  return json;
}

export function createHttpServer(deps: HttpDependencies = defaultDependencies) {
  return createServer((req, res) => {
    const startedAt = timestamp();
    let executionId: string | undefined;

    async function dispatch(): Promise<void> {
      const path = req.url?.split("?")[0] ?? "";
      if (req.method === "GET" && healthPaths.has(path)) {
        send(res, 200, JSON.stringify({ status: "ok", agent_id: "AG-EST", contract_version: "1.0" }));
        return;
      }
      if (req.method !== "POST" || !invokePaths.has(path)) {
        send(res, 404, JSON.stringify({ message: "Ruta desconocida." }));
        return;
      }

      let body: unknown;
      try {
        body = await readBody(req);
      } catch {
        sendFailure(res, "EST-INVALID-" + randomUUID(), startedAt, {
          code: "INVALID_INPUT", message: "El cuerpo debe contener JSON UTF-8 válido.", retryable: false
        });
        return;
      }

      executionId = correlation(body) ?? "EST-INVALID-" + randomUUID();
      const checked = checkInput(body);
      if ("message" in checked) {
        sendFailure(res, executionId, startedAt, { code: "INVALID_INPUT", message: checked.message, retryable: false });
        return;
      }
      send(res, 200, await runExecution(checked.request, deps));
    }

    void dispatch().catch((error: unknown) => {
      const { contractError } = dependencyFailure(error, "repository");
      executionId ??= "EST-INVALID-" + randomUUID();
      console.error("AG-EST", { execution_id: executionId, code: contractError.code });
      sendFailure(res, executionId, startedAt, contractError);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const server = createHttpServer();
  server.listen(port, () => {
    const address = server.address();
    console.log("AG-EST escuchando en el puerto", typeof address === "object" && address ? address.port : port);
  });
}
