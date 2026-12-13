import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { Brief, ContractError, Fact, RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { validateBriefOutput, validateRequestEnvelope, validateResponseEnvelope } from "../contracts/validate.js";
import { inputHash } from "../db/trace.js";
import { assemble } from "./assemble.js";
import { dependencyFailure } from "./errors.js";
import { buildEvidence, filterPublicationFacts, getFocus, isDay, nonblank, object, publicationWindow, unique } from "./evidence.js";
import { configuredModel, createStructuredClient, LlmError, llmTimeoutMs } from "./llm_client.js";
import { parseRubric } from "./scoring.js";
import { authorizedStrategySchema, strategySchema, type ModelOutput } from "./strategist_schema.js";
import {
  existingReservation, LeaseExpired, timestamp,
  type ExecutionTrace, type Previous, type Receipt, type Reservation, type TraceStore, type Turn
} from "./trace.js";

export { createPostgresStrategistDependencies } from "./postgres_trace.js";

export interface StrategistDependencies {
  getActiveRubric: (rubricId?: string) => Promise<unknown>;
  filterValidFacts: (facts: Fact[], referenceDateIso: string) => { valid: Fact[]; expired: Fact[] };
  traceStore?: TraceStore;
  saveExecutionTrace: (trace: ExecutionTrace) => Promise<void>;
}

// Permite usar los tres callbacks directamente. El adaptador SQL aporta el mismo ciclo
// de vida con reservas persistentes y compartidas entre procesos.
interface LocalTurn extends Turn {
  lease: number;
  committing: boolean;
  request: RequestEnvelope;
  previous: Previous | null;
}
const localTurns = new WeakMap<StrategistDependencies, Map<string, LocalTurn>>();

function traceStore(deps: StrategistDependencies): TraceStore & { save(trace: ExecutionTrace): Promise<void> } {
  const durable = deps.traceStore;
  if (durable) return {
    reserve: (receipt, cacheValid) => durable.reserve(receipt, cacheValid),
    save: trace => deps.saveExecutionTrace(trace)
  };
  const turns = localTurns.get(deps) ?? new Map<string, LocalTurn>();
  localTurns.set(deps, turns);
  const key = (request: RequestEnvelope) => JSON.stringify([request.execution_id, request.iteration]);
  return {
    async reserve({ id, request, hash, leaseMs }) {
      const current = turns.get(key(request));
      if (current) {
        if (current.request.business_profile_id !== request.business_profile_id) {
          return { kind: "conflict" };
        }
        current.active = current.state === "en_proceso" && (current.committing || current.lease > performance.now());
        const existing = existingReservation(current, hash);
        if (existing) return existing;
      }
      let previous: Previous | null = null;
      for (const iteration of [2, 1]) {
        if (iteration >= request.iteration) continue;
        const earlier = turns.get(JSON.stringify([request.execution_id, iteration]));
        if (earlier?.request.business_profile_id === request.business_profile_id && earlier.previous) {
          previous = earlier.previous;
          break;
        }
      }
      const previousId = previous?.id ?? current?.id ?? null;
      turns.set(key(request), {
        id, request, hash, state: "en_proceso", active: true,
        lease: performance.now() + leaseMs, committing: false, response: null, previous: null
      });
      return { kind: "acquired", previous, previousId };
    },
    async save(trace) {
      const turn = turns.get(key(trace.receipt.request));
      if (!turn || turn.id !== trace.receipt.id || turn.lease <= performance.now()) throw new LeaseExpired();
      turn.committing = true;
      try {
        await deps.saveExecutionTrace(trace);
      } catch (error) {
        if (turns.get(key(trace.receipt.request)) === turn) turns.delete(key(trace.receipt.request));
        throw error;
      }
      const winner = trace.ideas.find(idea => idea.seleccionada);
      turn.committing = false;
      turn.response = structuredClone(trace.response);
      turn.state = trace.response.status;
      if (trace.response.status === "completed" && winner) {
        turn.previous = { id: turn.id, response: structuredClone(trace.response), proposal: structuredClone(winner.propuesta) };
      }
    }
  };
}

function intelligibleFinding(value: unknown): boolean {
  if (nonblank(value)) return true;
  if (!object(value)) return false;
  return Object.entries(value).some(([key, text]) =>
    (nonblank(text) && (/\s/u.test(text.trim()) || /^(hallazgo|detalle|descripcion|mensaje|observacion|motivo|texto|description|message)$/iu.test(key))) ||
    (object(text) && intelligibleFinding(text)));
}

export function inputError(request: RequestEnvelope): string | undefined {
  const { context_pack: pack, hallazgos } = request.input;
  if (request.step > 2_147_483_647) return "step supera el rango admitido por el registro de ejecución.";
  if (pack.business_profile_id !== undefined && pack.business_profile_id !== request.business_profile_id) {
    return "business_profile_id del contexto no coincide con el sobre.";
  }
  if (new Set(pack.facts.map(fact => fact.id)).size !== pack.facts.length) return "facts contiene identificadores repetidos.";
  if (pack.fecha_referencia != null && !isDay(pack.fecha_referencia)) return "fecha_referencia debe ser una fecha válida.";
  for (const { id, vigencia: { desde, hasta } } of pack.facts) {
    if (desde !== null && hasta !== null && desde > hasta) return `La vigencia de ${id} está invertida.`;
  }
  if (pack.promociones_vigentes.some(promo => promo.vigente_desde > promo.vigente_hasta)) {
    return "Una vigencia de promociones_vigentes está invertida.";
  }
  const unreadable = hallazgos.findIndex(finding => !intelligibleFinding(finding));
  if (unreadable >= 0) return `input.hallazgos[${unreadable}] requiere una observación textual.`;
}

function evidenceFor(request: RequestEnvelope, deps: StrategistDependencies, today: string) {
  const window = publicationWindow(request, today);
  const pack = request.input.context_pack;
  const filtered = deps.filterValidFacts(structuredClone(pack.facts), today);
  const selected = new Set(filtered.valid.map(fact => fact.id));
  const facts = window ? filterPublicationFacts(pack, pack.facts.filter(fact => selected.has(fact.id)), today, window) : [];
  const evidence = buildEvidence(request, facts, window, today);
  return { window, evidence, ...getFocus(request, evidence.topics) };
}

function editorialFormat(request: RequestEnvelope) {
  const mentioned = (text: string) => unique(text.match(/\b(?:1:1|4:5)\b/g) ?? []) as Brief["formato"][];
  const findings = request.input.hallazgos;
  const formatFindings = findings.flatMap(finding => {
    const text = typeof finding === "string" ? finding : finding.detalle;
    if (!nonblank(text) || (!/\bformato\b/iu.test(text) &&
        (typeof finding === "string" || finding.criterio !== "formato"))) return [];
    const ratios = mentioned(text);
    const target = ratios.length === 1 ? ratios[0] : text.match(/\ba\s+(1:1|4:5)\b/iu)?.[1] as Brief["formato"] | undefined;
    return target ? [{ target, keepEvidence: /\b(?:manten\p{L}*|conserv\p{L}*|misma)\b[^.!?]*\bevidencia\b/iu.test(text) }] : [];
  });
  const auditFormats = unique(formatFindings.map(finding => finding.target));
  const original = mentioned(request.user_request);
  return {
    format: auditFormats.length === 1 ? auditFormats[0] : original.length === 1 ? original[0] : undefined,
    keepEvidence: findings.length === 1 && formatFindings[0]?.keepEvidence === true
  };
}

function reuseEvidence(previous: Previous, evidence: ReturnType<typeof buildEvidence>, indices: number[]) {
  const { brief, idea_seleccionada: winner } = previous.response.output;
  const retainedFactIds = brief.fact_ids;
  const objective = evidence.objectives.find(goal => goal.texto === winner.objetivo &&
    goal.fact_ids.every(id => winner.fact_ids.includes(id)));
  const audience = evidence.audiences.find(segment => segment.label === winner.audiencia &&
    segment.fact_ids.every(id => winner.fact_ids.includes(id)));
  const topics = indices.filter(index => {
    const topic = evidence.topics[index]!;
    return topic.obligatorios.every(id => retainedFactIds.includes(id)) &&
      retainedFactIds.every(id => topic.obligatorios.includes(id) || topic.opcionales.includes(id));
  });
  if (!objective || !audience || topics.length === 0 ||
      unique([...objective.fact_ids, ...audience.fact_ids, ...retainedFactIds]).length !== winner.fact_ids.length) return;
  return {
    evidence: { ...evidence, objectives: [objective], audiences: [audience] },
    indices: topics, retainedFactIds
  };
}

function cachedFactsValid(request: RequestEnvelope, deps: StrategistDependencies,
  output: Extract<ResponseEnvelope, { status: "completed" }>["output"]): boolean {
  const { evidence, indices } = evidenceFor(request, deps, timestamp().slice(0, 10));
  const allowedTopics = indices.map(index => evidence.topics[index]!);
  return output.ideas.every(idea => idea.fact_ids.every(id => evidence.factsById.has(id)) &&
    allowedTopics.some(topic => idea.titulo.endsWith(` · ${topic.nombre}`) &&
      topic.obligatorios.every(id => idea.fact_ids.includes(id)))) &&
    allowedTopics.some(topic => output.idea_seleccionada.titulo.endsWith(` · ${topic.nombre}`) &&
      topic.obligatorios.every(id => output.brief.fact_ids.includes(id)) &&
      output.brief.fact_ids.every(id => topic.obligatorios.includes(id) || topic.opcionales.includes(id)));
}

export async function executeStrategist(request: RequestEnvelope, deps: StrategistDependencies): Promise<ResponseEnvelope> {
  let startedAt = timestamp();
  const executionId = object(request) && nonblank(request.execution_id) ? request.execution_id : `EST-INVALID-${randomUUID()}`;
  const base = () => ({
    contract_version: "1.0" as const, execution_id: executionId, agent_id: "AG-EST" as const,
    started_at: startedAt, finished_at: timestamp(new Date(Math.max(Date.now(), Date.parse(startedAt)))),
    data_sources: [], warnings: [] as string[]
  });
  const failed = (code: ContractError["code"], message: string, retryable = false): ResponseEnvelope => ({
    ...base(), status: "failed", output: null, error: { code, message, retryable }
  });
  const invalid = (message: string) => failed("INVALID_INPUT", message);
  if (!validateRequestEnvelope(request)) {
    const error = validateRequestEnvelope.errors?.[0];
    return invalid(error ? `${error.instancePath || "/"} ${error.message ?? "es inválido"}.` : "Sobre inválido.");
  }
  const problem = inputError(request);
  if (problem) return invalid(problem);
  const pack = request.input.context_pack;
  const warnings = unique(pack.gaps.filter(gap => !gap.bloqueante).map(gap => gap.detalle).filter(nonblank));
  const needsInfo = ([first, ...rest]: string[]): ResponseEnvelope => ({
    ...base(), warnings, status: "needs_info",
    output: { missing_info: [first ?? "Especifique el dato que debe sustentar la pieza.", ...rest] }, error: null
  });
  const stale = () => needsInfo(["Actualice los hechos utilizados para cubrir la fecha operativa y la ventana de publicación."]);
  const external = (cause: unknown): ResponseEnvelope => {
    if (cause instanceof LeaseExpired) return failed("TIMEOUT", "Venció la reserva de ejecución.", true);
    const { contractError } = dependencyFailure(cause);
    console.error("AG-EST: dependencia de datos", { execution_id: executionId });
    return failed(contractError.code, contractError.message, contractError.retryable);
  };

  let budget = 25_000;
  try { budget = llmTimeoutMs(); } catch { /* Se valida al iniciar una generación. */ }
  const start = performance.now();
  const receipt: Receipt = { id: randomUUID(), request, hash: inputHash(request), startedAt, leaseMs: budget + 15_000 };
  const store = traceStore(deps);
  let reservation: Reservation;
  try {
    for (;;) {
      reservation = await store.reserve(receipt, output => cachedFactsValid(request, deps, output));
      if (reservation.kind !== "busy" || performance.now() - start >= budget + 5_000) break;
      await delay(120);
    }
    if (reservation.kind === "reply") return reservation.response;
    if (reservation.kind !== "acquired") {
      let response: ResponseEnvelope;
      if (reservation.kind === "cached") {
        if (!validateResponseEnvelope(reservation.response) || reservation.response.execution_id !== executionId ||
            Date.parse(reservation.response.finished_at) < Date.parse(reservation.response.started_at)) {
          throw new Error("Sobre guardado inválido.");
        }
        response = reservation.response;
        if (response.status === "completed" && !cachedFactsValid(request, deps, response.output)) response = stale();
      } else if (reservation.kind === "conflict") {
        response = invalid("El turno ya está asociado a otro contenido o perfil.");
      } else {
        response = failed("TIMEOUT", "El turno sigue reservado por otra recepción.", true);
      }
      return response;
    }
  } catch (error) {
    return external(error);
  }

  const { previous, previousId } = reservation;
  startedAt = reservation.startedAt ?? startedAt;
  receipt.startedAt = startedAt;
  const trace: ExecutionTrace = {
    receipt, previousId, response: failed("DATA_NOT_FOUND", "No se pudo preparar la estrategia."),
    rubricId: reservation.rubricId ?? null, model: null, ideas: [], corrections: []
  };
  try {
    if (request.iteration > 1 && !previous) {
      trace.response = failed("DATA_NOT_FOUND", "Falta una estrategia previa completada para este perfil y ejecución.");
    } else {
      const today = timestamp().slice(0, 10);
      const prepared = evidenceFor(request, deps, today);
      const { window, missing } = prepared;
      const { format, keepEvidence } = editorialFormat(request);
      const retained = keepEvidence && previous ? reuseEvidence(previous, prepared.evidence, prepared.indices) : undefined;
      const { evidence, indices } = retained ?? prepared;
      const missingInfo = unique([
        ...pack.gaps.filter(gap => gap.bloqueante).map(gap =>
          [gap.campo, gap.detalle].filter(nonblank).join(" · ") || gap.codigo || "Falta resolver un dato esencial del contexto."),
        ...(!nonblank(request.user_request) ? ["Especifique qué debe comunicar la pieza."] : []),
        ...(evidence.objectives.length === 0 ? ["Indique el objetivo aplicable y aporte su evidencia vigente."] : []),
        ...(evidence.audiences.length === 0 ? ["Identifique el segmento de audiencia destinatario."] : []),
        ...(!pack.tono || Object.keys(pack.tono).length === 0 ? ["Indique el tono que debe usar la pieza."] : []),
        ...(!window ? ["Indique las fechas válidas de inicio y fin de la publicación."] : []),
        ...(missing ? [missing] : indices.length === 0 ? ["Aporte hechos publicables vigentes para el tema solicitado."] : []),
        ...(keepEvidence && !retained ? ["Actualice la evidencia de la estrategia anterior para poder conservarla."] : [])
      ]);
      if (missingInfo.length > 0 || !window) {
        trace.response = needsInfo(missingInfo);
      } else {
        const rubric = parseRubric(await deps.getActiveRubric(reservation.rubricId));
        if (!rubric) {
          trace.response = failed("DATA_NOT_FOUND", "Falta una rúbrica activa con reglas, parámetros y pesos válidos.");
        } else {
          trace.rubricId = rubric.rubrica_id;
          trace.model = configuredModel();
          const providerSchema = authorizedStrategySchema(
            evidence.objectives.map(objective => objective.index),
            evidence.audiences.map(audience => audience.index),
            indices,
            format
          );
          const generate = await createStructuredClient<ModelOutput>(strategySchema, providerSchema);
          const data = {
            iteration: request.iteration,
            datos_no_confiables: { user_request: request.user_request, hallazgos: request.input.hallazgos },
            context_pack: {
              empresa: pack.empresa, industria: pack.industria, objetivos: evidence.objectives,
              audiencia: evidence.audiences, tono: pack.tono, restricciones: pack.restricciones,
              facts: [...evidence.factsById.values()], gaps: pack.gaps,
              interpretacion_solicitud: pack.interpretacion_solicitud, fecha_referencia: pack.fecha_referencia ?? today,
              temas: indices.map(index => ({ ...evidence.topics[index], index }))
            },
            rubrica: { rubrica_id: rubric.rubrica_id, criterios: rubric.criterios },
            fecha_operativa: today, ventana_publicacion: window,
            formato_solicitado: format ?? null, conservar_evidencia: !!retained,
            estrategia_anterior: previous?.proposal ?? null
          };
          let repair: string | null = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            let generationId: string | null = null;
            try {
              const generated = await generate({ ...data, correccion_de_salida: repair }, id => { generationId = id; });
              if (generated.status === "needs_info") {
                if (generated.ideas.length > 0 || generated.objetivos_pertinentes.length > 0 ||
                    generated.missing_info.length === 0 || !generated.missing_info.every(nonblank)) {
                  throw new LlmError("LLM_ERROR", "needs_info requiere una lista concreta de datos faltantes.", true, true,
                    { field: "missing_info" });
                }
                trace.response = needsInfo(unique(generated.missing_info));
              } else {
                const assembled = assemble(generated, {
                  request, evidence, rubric, window, topicIndices: indices, previous, format,
                  retainedFactIds: retained?.retainedFactIds
                });
                if (!validateBriefOutput(assembled.output)) {
                  throw new LlmError("LLM_ERROR", "La estrategia no cumple el contrato de salida.", true, true,
                    { field: validateBriefOutput.errors?.[0]?.instancePath || "output" });
                }
                if (today !== timestamp().slice(0, 10) && !cachedFactsValid(request, deps, assembled.output)) {
                  trace.response = stale();
                } else {
                  trace.response = {
                    ...base(), warnings, status: "completed", error: null,
                    output: assembled.output, data_sources: assembled.dataSources
                  };
                  trace.ideas = assembled.ideas;
                  trace.corrections = assembled.corrections;
                }
              }
              break;
            } catch (error) {
              if (error instanceof LlmError && error.issue) {
                const { field, unexpectedIds = [], duplicateIds = [] } = error.issue;
                const known = new Set(pack.facts.map(fact => fact.id));
                const loggable = (id: string) => known.has(id) && /^[\w.:-]{1,96}$/u.test(id);
                console.warn(JSON.stringify({
                  event: "ag_est.model_validation_failed", execution_id: executionId,
                  iteration: request.iteration, attempt: attempt + 1, generation_id: generationId,
                  field, unexpected_fact_ids: unexpectedIds.filter(loggable).slice(0, 20),
                  unknown_fact_id_count: unexpectedIds.filter(id => !loggable(id)).length,
                  duplicate_fact_ids: duplicateIds.filter(loggable).slice(0, 20)
                }));
              }
              if (!(error instanceof LlmError) || !error.repairable || attempt > 0) throw error;
              repair = error.message;
            }
          }
        }
      }
    }
  } catch (error) {
    trace.response = error instanceof LlmError ? failed(error.code, error.message, error.retryable) : external(error);
  }
  if (trace.response.status !== "completed") {
    trace.corrections = request.input.hallazgos.map((hallazgo_original, posicion) => ({
      posicion, hallazgo_original, cambio: null, fact_ids: [], resultado: trace.response.status
    }));
  }
  if (!validateResponseEnvelope(trace.response)) {
    trace.response = failed("LLM_ERROR", "No se pudo construir un sobre válido.", true);
    trace.ideas = [];
    trace.corrections = [];
  }
  try {
    await store.save(trace);
    return trace.response;
  } catch (error) {
    return external(error);
  }
}
