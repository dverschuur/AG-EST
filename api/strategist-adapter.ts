import type { Idea, JsonObject, JsonValue, RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { validateResponseEnvelope } from "../contracts/validate.js";
import type { Repository, StrategistDependencies, StrategyResult } from "./dependencies.js";
import { dependencyFailure, ExecutionFailure } from "./errors.js";

type Completed = Extract<ResponseEnvelope, { status: "completed" }>;
type Evaluation = StrategyResult["evaluaciones"][number];

interface CoreAudit {
  ideas: { idea_id: Idea["id"]; evaluaciones: Omit<Evaluation, "idea_id">[] }[];
  corrections: StrategyResult["correcciones"];
}

interface PreviousStrategy {
  id: string;
  response: Completed;
  proposal: JsonObject;
}

interface CoreCallbacks {
  filterValidFacts: NonNullable<Repository["filterValidFacts"]>;
  traceStore: {
    reserve(): Promise<{ kind: "acquired"; previous: PreviousStrategy | null; previousId: string | null }>;
    record(): Promise<void>;
  };
  saveExecutionTrace(audit: CoreAudit): Promise<void>;
}

export type CoreStrategist = (request: RequestEnvelope, deps: StrategistDependencies & CoreCallbacks) =>
  Promise<ResponseEnvelope | StrategyResult>;

function auditFields(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

const schemaModule = "../core/strategist_schema.js";

async function previousStrategy(request: RequestEnvelope, deps: StrategistDependencies): Promise<PreviousStrategy | null> {
  if (request.iteration === 1 || !deps.history.getExecutionHistory) return null;

  const history = await deps.history.getExecutionHistory(request.execution_id);
  const prior = history.filter(row => row.estado === "completed" && !row.reutiliza_invocacion_id &&
    row.business_profile_id === request.business_profile_id && row.iteration < request.iteration).at(-1);
  const response = prior?.output_generado;
  if (!prior || !response || !validateResponseEnvelope(response) || response.status !== "completed" ||
      response.execution_id !== request.execution_id) return null;

  const { brief, idea_seleccionada: winner } = response.output;
  const grade = (criterion: string) => auditFields(prior.evaluaciones.find(row =>
    row.idea_id === winner.id && row.criterio_id === criterion)?.evidencia);
  const editorial = grade("diferenciacion");
  const audience = grade("audiencia");
  const { callsToAction }: { callsToAction: Record<string, string> } = await import(schemaModule);
  const cta = Object.keys(callsToAction).find(key => callsToAction[key] === brief.cta);
  if (typeof editorial?.angulo !== "string" || typeof editorial.composicion !== "string" ||
      audience?.enfoque === undefined || cta === undefined) return null;

  return { id: prior.invocacion_id, response, proposal: {
    angulo: editorial.angulo, composicion: editorial.composicion,
    objetivo: winner.objetivo, audiencia: winner.audiencia, enfoque_audiencia: audience.enfoque,
    formato: winner.formato, cta, evidencia: [...brief.fact_ids].sort()
  } };
}

export async function invokeStrategist(execute: CoreStrategist, request: RequestEnvelope,
    deps: StrategistDependencies): Promise<StrategyResult> {
  let audit: CoreAudit | undefined;
  let repositoryError: ExecutionFailure | undefined;

  async function fromRepository<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      repositoryError = dependencyFailure(error, "repository");
      throw repositoryError;
    }
  }

  const result = await execute(request, {
    ...deps,
    getActiveRubric: () => fromRepository(deps.getActiveRubric),
    filterValidFacts(facts, referenceDateIso) {
      if (!deps.history.filterValidFacts) throw new ExecutionFailure("EXTERNAL_API_ERROR", false);
      return deps.history.filterValidFacts(facts, referenceDateIso);
    },
    traceStore: {
      // beginExecution ya reservó el turno. El núcleo recibe la reserva y entrega su auditoría en memoria.
      async reserve() {
        const previous = await fromRepository(() => previousStrategy(request, deps));
        return { kind: "acquired", previous, previousId: deps.trace.invocacion_anterior_id };
      },
      async record() {}
    },
    async saveExecutionTrace(value) { audit = value; }
  });

  if (repositoryError) throw repositoryError;
  if ("response" in result) return result;
  if (!validateResponseEnvelope(result) || (result.status === "completed" && !audit)) {
    throw new ExecutionFailure("LLM_ERROR", true);
  }

  return {
    response: { ...result, started_at: deps.trace.started_at },
    evaluaciones: audit?.ideas.flatMap(({ idea_id, evaluaciones }) =>
      evaluaciones.map(({ criterio_id, nota, evidencia }) => ({ idea_id, criterio_id, nota, evidencia }))) ?? [],
    correcciones: audit?.corrections.map(({ posicion, cambio, fact_ids, resultado }) =>
      ({ posicion, cambio, fact_ids, resultado })) ?? []
  };
}
