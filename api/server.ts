import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import type { RequestEnvelope } from "../contracts/models.js";
import { validateRequestEnvelope } from "../contracts/validate.js";
import { defaultDependencies, type HttpDependencies } from "./dependencies.js";
import { dependencyFailure, ExecutionFailure } from "../core/errors.js";
import { inputError } from "../core/strategist.js";

import { createStrategyMock } from "../mocks/strategy.js";
import {
  correlation, decodeJson, failure, healthPaths, invokePaths, mockInvokePath,
  prepareEnvelope, readBody, send, sendFailure, timestamp
} from "./transport.js";

function checkInput(body: unknown): { request: RequestEnvelope } | { message: string } {
  if (!validateRequestEnvelope(body)) {
    const first = validateRequestEnvelope.errors?.[0];
    return { message: first ? `${first.instancePath || "/"} ${first.message}` : "Sobre inválido." };
  }

  const message = inputError(body);
  return message ? { message } : { request: body };
}

async function runExecution(request: RequestEnvelope, deps: HttpDependencies): Promise<string> {
  const response = await deps.executeStrategist(request);
  return prepareEnvelope(response, request.execution_id, new ExecutionFailure("EXTERNAL_API_ERROR", false)).json;
}

export function createHttpServer(deps: HttpDependencies = defaultDependencies,
    { forwarded = false, timeoutMs = 35_000 } = {}) {
  const mock = createStrategyMock();
  const timeoutError = new ExecutionFailure("TIMEOUT", true).contractError;
  return createServer((req, res) => {
    const startedAt = timestamp();
    let executionId: string | undefined;
    let deadline: NodeJS.Timeout | undefined;

    async function dispatch(): Promise<void> {
      const path = req.url?.split("?")[0] ?? "";
      if (req.method === "GET" && healthPaths.has(path)) {
        send(res, 200, JSON.stringify({ status: "ok", agent_id: "AG-EST", contract_version: "1.0" }));
        return;
      }
      const useMock = path === mockInvokePath;
      if (req.method !== "POST" || (!useMock && !invokePaths.has(path))) {
        send(res, 404, JSON.stringify({ message: "Ruta desconocida." }));
        return;
      }

      let body: unknown;
      let receiptStartedAt = startedAt;
      const upload = new AbortController();
      if (!forwarded) {
        deadline = setTimeout(() => {
          sendFailure(res, executionId ?? "EST-INVALID-" + randomUUID(), startedAt, timeoutError);
          upload.abort(new ExecutionFailure("TIMEOUT", true));
        }, timeoutMs).unref();
      }
      let raw = await readBody(req, (forwarded ? 3 : 2) * 1024 * 1024, upload.signal);
      if (forwarded) {
        const packet = decodeJson(raw) as { raw_base64: string; execution_id: string; started_at: string };
        raw = Buffer.from(packet.raw_base64, "base64");
        executionId = packet.execution_id;
        receiptStartedAt = packet.started_at;
      }
      let invalidMessage: string | undefined;
      try {
        body = decodeJson(raw);
      } catch {
        body = { raw_base64: raw.toString("base64") };
        invalidMessage = "El cuerpo debe contener JSON UTF-8 válido.";
      }

      executionId ??= correlation(body) ?? "EST-INVALID-" + randomUUID();
      const checked = invalidMessage ? { message: invalidMessage } : checkInput(body);
      if ("message" in checked) {
        const response = failure(executionId, receiptStartedAt, {
          code: "INVALID_INPUT", message: checked.message, retryable: false
        });
        if (!correlation(body)) response.warnings.push("AG-EST generó la correlación local de esta recepción.");
        try {
          if (!useMock) await deps.recordInvalidInput(body, response);
        } catch {
          console.error("AG-EST: entrada inválida pendiente de registro", { execution_id: executionId });
        }
        send(res, 200, prepareEnvelope(response, executionId, new ExecutionFailure("EXTERNAL_API_ERROR", false)).json);
        return;
      }
      if (useMock) {
        const response = await mock.invoke(checked.request);
        send(res, 200, prepareEnvelope(response, executionId, new ExecutionFailure("EXTERNAL_API_ERROR", false)).json);
        return;
      }
      send(res, 200, await runExecution(checked.request, deps));
    }

    void dispatch().catch((error: unknown) => {
      const { contractError } = dependencyFailure(error, "repository");
      executionId ??= "EST-INVALID-" + randomUUID();
      console.error("AG-EST", { execution_id: executionId, code: contractError.code });
      sendFailure(res, executionId, startedAt, contractError);
    }).finally(() => clearTimeout(deadline));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const server = createHttpServer();
  server.listen(port, "0.0.0.0", () => {
    const address = server.address();
    console.log("AG-EST escuchando en el puerto", typeof address === "object" && address ? address.port : port);
  });
}
