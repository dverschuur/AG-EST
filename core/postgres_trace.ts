import type { Pool } from "pg";
import * as repository from "../db/repository.js";
import { PROMPT_VERSION } from "./llm_client.js";
import type { StrategistDependencies } from "./strategist.js";
import { callsToAction } from "./strategist_schema.js";
import type { Previous } from "./trace.js";
import { object } from "./evidence.js";

// Las primeras trazas de la API guardaban la idea pública y el detalle editorial en las evaluaciones.
async function previousStrategy(previous: Previous | null, pool?: Pool): Promise<Previous | null> {
  if (!previous || typeof previous.proposal.angulo === "string") return previous;
  const { execution_id, output: { idea_seleccionada: winner, brief } } = previous.response;
  const rows = await repository.getExecutionHistory(execution_id, pool);
  const grades = rows.find(row => row.invocacion_id === previous.id)?.evaluaciones;
  const evidence = (id: string) => grades?.find(row => row.idea_id === winner.id && row.criterio_id === id)?.evidencia;
  const editorial = evidence("diferenciacion");
  const audience = evidence("audiencia");
  const cta = Object.entries(callsToAction).find(([, label]) => label === brief.cta)?.[0];
  if (!object(editorial) || typeof editorial.angulo !== "string" || typeof editorial.composicion !== "string" ||
      !object(audience) || audience.enfoque === undefined || !cta) return null;
  return { ...previous, proposal: {
    angulo: editorial.angulo, composicion: editorial.composicion, objetivo: winner.objetivo,
    audiencia: winner.audiencia, enfoque_audiencia: audience.enfoque, formato: winner.formato,
    cta, evidencia: [...brief.fact_ids].sort()
  } };
}

export function createPostgresStrategistDependencies(
  pool?: Pool, filterValidFacts = repository.filterValidFacts
): StrategistDependencies {
  return {
    filterValidFacts,
    getActiveRubric: id => repository.getActiveRubric(id, pool),
    traceStore: {
      async reserve(receipt, cacheValid) {
        const result = await repository.beginExecution(receipt.request, {
          id: receipt.id, leaseMs: receipt.leaseMs, waitMs: Math.min(30_000, receipt.leaseMs),
          cacheValid
        }, pool);
        if (result.kind === "reply") return result;
        const { trace, previous } = result;
        return {
          kind: "acquired", previous: await previousStrategy(previous, pool), previousId: trace.invocacion_anterior_id,
          startedAt: trace.started_at, rubricId: trace.rubrica_id!
        };
      }
    },
    async saveExecutionTrace({ receipt, previousId, response, rubricId, model, ideas, corrections }) {
      const { request } = receipt;
      await repository.saveExecutionTrace({
        invocacion_id: receipt.id, invocacion_anterior_id: previousId, reutiliza_invocacion_id: null,
        execution_id: request.execution_id, iteration: request.iteration, business_profile_id: request.business_profile_id,
        solicitud_original: request.user_request, input_recibido: request, rubrica_id: rubricId,
        started_at: receipt.startedAt, finished_at: response.finished_at, estado: response.status,
        fuentes_consultadas: response.data_sources, output_generado: response,
        evaluaciones: ideas.flatMap(idea => idea.evaluaciones.map(row => ({ ...row, idea_id: idea.idea_id }))),
        correcciones: corrections
      }, { ideas, model, promptVersion: PROMPT_VERSION }, pool);
    }
  };
}
