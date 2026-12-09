import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  correlation, decodeJson, healthPaths, invokePaths, mockInvokePath,
  prepareEnvelope, readBody, send, sendFailure, timestamp
} from "./transport.js";
import { ExecutionFailure } from "../core/errors.js";

export function createGateway(n8nUrl = "http://127.0.0.1:5678", timeoutMs = 35_000) {
  return createServer(async (req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    const startedAt = timestamp();
    const health = req.method === "GET" && healthPaths.has(path);
    const invoke = req.method === "POST" && (invokePaths.has(path) || path === mockInvokePath);
    if (!health && !invoke) {
      send(res, 404, JSON.stringify({ message: "Ruta desconocida." }));
      return;
    }

    let executionId = "EST-INVALID-" + randomUUID();
    const signal = AbortSignal.timeout(health ? 2000 : timeoutMs);
    const route = health ? "/webhook/ag-est/health" :
      path === mockInvokePath ? mockInvokePath : "/webhook/ag-est/invoke";

    try {
      let body: string | undefined;
      if (invoke) {
        const raw = await readBody(req, 2 * 1024 * 1024, signal);
        try { executionId = correlation(decodeJson(raw)) ?? executionId; } catch { /* Se valida en el worker. */ }
        body = JSON.stringify({ execution_id: executionId, started_at: startedAt, raw_base64: raw.toString("base64") });
      }

      const upstream = await fetch(n8nUrl + route, {
        ...(body === undefined ? {} : { method: "POST", body, headers: { "Content-Type": "application/json" } }),
        redirect: "error", signal
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        throw new Error("El webhook de n8n no está disponible.");
      }
      const value: unknown = await upstream.json();
      if (health) {
        if (!value || typeof value !== "object" || !("status" in value) || value.status !== "ok" ||
            !("agent_id" in value) || value.agent_id !== "AG-EST" ||
            !("contract_version" in value) || value.contract_version !== "1.0") throw new Error("Health inválido.");
        send(res, 200, JSON.stringify(value));
        return;
      }
      send(res, 200, prepareEnvelope(value, executionId, new ExecutionFailure("EXTERNAL_API_ERROR", true)).json);
    } catch (error) {
      if (health) {
        send(res, 503, JSON.stringify({ status: "unavailable" }));
        return;
      }
      if (error instanceof ExecutionFailure && error.code === "INVALID_INPUT") {
        sendFailure(res, executionId, startedAt, error.contractError);
        return;
      }
      console.error("AG-EST: error de transporte", { execution_id: executionId, timeout: signal.aborted });
      sendFailure(res, executionId, startedAt, new ExecutionFailure(
        signal.aborted ? "TIMEOUT" : "EXTERNAL_API_ERROR", true
      ).contractError);
    }
  });
}
