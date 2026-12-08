import type { Fact, Idea, JsonObject, RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";

export interface Receipt {
  id: string;
  request: RequestEnvelope;
  hash: string;
  startedAt: string;
  leaseMs: number;
}

export type Completed = Extract<ResponseEnvelope, { status: "completed" }>;

export interface Previous {
  id: string;
  response: Completed;
  proposal: JsonObject;
}

export type Reservation =
  | { kind: "acquired"; previous: Previous | null; previousId: string | null }
  | { kind: "busy" | "conflict"; id: string }
  | { kind: "cached"; id: string; response: ResponseEnvelope };

export interface Evaluation {
  criterio_id: string;
  nota: 0 | 1 | 2;
  peso_aplicado: string;
  evidencia: JsonObject;
}

export interface TracedIdea {
  idea_id: Idea["id"];
  propuesta: JsonObject;
  puntaje: string;
  seleccionada: boolean;
  evaluaciones: Evaluation[];
  hechos: { fact: Fact; uso: "estrategico" | "publicable" }[];
}

export interface Correction {
  posicion: number;
  hallazgo_original: RequestEnvelope["input"]["hallazgos"][number];
  cambio: string | null;
  fact_ids: string[];
  resultado: string;
}

export interface ExecutionTrace {
  receipt: Receipt;
  response: ResponseEnvelope;
  previousId: string | null;
  rubricId: string | null;
  model: string | null;
  ideas: TracedIdea[];
  corrections: Correction[];
}

export interface TraceStore {
  reserve(receipt: Receipt): Promise<Reservation>;
  record(receipt: Receipt, response: ResponseEnvelope, previousId: string | null, reusedId: string | null): Promise<void>;
}

export class LeaseExpired extends Error {}

export function timestamp(d = new Date()): string {
  return new Date(d.getTime() - 4 * 3_600_000).toISOString().replace("Z", "-04:00");
}

export function orphanedResponse(executionId: string, startedAt: string): ResponseEnvelope {
  return {
    contract_version: "1.0", execution_id: executionId, agent_id: "AG-EST",
    status: "failed", output: null, data_sources: [], warnings: [],
    error: { code: "TIMEOUT", retryable: true, message: "Venció la reserva de ejecución." },
    started_at: startedAt, finished_at: timestamp(new Date(Math.max(Date.now(), Date.parse(startedAt))))
  };
}

export interface Turn {
  id: string;
  hash: string;
  state: ResponseEnvelope["status"] | "en_proceso";
  active: boolean;
  response: ResponseEnvelope | null;
}

export function existingReservation(turn: Turn, hash: string): Reservation | undefined {
  if (turn.state === "completed" && turn.hash !== hash) return { kind: "conflict", id: turn.id };
  if (turn.active) return { kind: turn.hash === hash ? "busy" : "conflict", id: turn.id };
  if (turn.hash === hash && turn.response &&
      !(turn.response.status === "failed" && turn.response.error.retryable)) {
    return { kind: "cached", id: turn.id, response: turn.response };
  }
}
