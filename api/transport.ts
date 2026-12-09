import type { IncomingMessage, ServerResponse } from "node:http";
import type { ContractError, ResponseEnvelope } from "../contracts/models.js";
import { validateResponseEnvelope } from "../contracts/validate.js";
import { ExecutionFailure } from "../core/errors.js";

export const healthPaths = new Set(["/health", "/webhook/ag-est/health"]);
export const invokePaths = new Set(["/invoke", "/webhook/ag-est/invoke"]);
export const mockInvokePath = "/webhook/ag-est-mock/invoke";

export function decodeJson(buffer: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
}

export function timestamp(earliest = 0): string {
  const instant = Math.max(Date.now(), earliest);
  return new Date(instant - 4 * 60 * 60 * 1000).toISOString().replace("Z", "-04:00");
}

export function send(res: ServerResponse, status: number, json: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(json);
}

export function correlation(body: unknown): string | undefined {
  if (body && typeof body === "object" && "execution_id" in body &&
      typeof body.execution_id === "string" && /\S/.test(body.execution_id)) {
    return body.execution_id;
  }
}

export function readBody(req: IncomingMessage, limit: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    function cleanup() {
      req.off("data", append);
      req.off("end", finish);
      req.off("aborted", interrupted);
      signal?.removeEventListener("abort", timeout);
    }
    function fail(error: unknown) {
      cleanup();
      req.resume();
      reject(error);
    }
    function append(chunk: Buffer) {
      bytes += chunk.length;
      if (bytes > limit) {
        fail(new ExecutionFailure("INVALID_INPUT", false));
        return;
      }
      chunks.push(chunk);
    }
    function finish() {
      cleanup();
      resolve(Buffer.concat(chunks, bytes));
    }
    function interrupted() {
      fail(new Error("El remitente cerró la conexión."));
    }
    function timeout() {
      fail(signal?.reason);
    }
    if (signal?.aborted) return timeout();
    req.on("data", append);
    req.once("end", finish);
    req.once("aborted", interrupted);
    signal?.addEventListener("abort", timeout, { once: true });
  });
}

export function failure(executionId: string, startedAt: string,
    error: ContractError): Extract<ResponseEnvelope, { status: "failed" }> {
  return {
    contract_version: "1.0", agent_id: "AG-EST", execution_id: executionId,
    status: "failed", output: null, data_sources: [], warnings: [], error,
    started_at: startedAt, finished_at: timestamp(Date.parse(startedAt))
  };
}

export function prepareEnvelope(value: unknown, executionId: string, invalid: ExecutionFailure) {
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

export function sendFailure(res: ServerResponse, executionId: string, startedAt: string, error: ContractError): void {
  const value = failure(executionId, startedAt, error);
  // Este sobre se construye únicamente con la correlación y las constantes del transporte.
  if (validateResponseEnvelope(value)) send(res, 200, JSON.stringify(value));
}
