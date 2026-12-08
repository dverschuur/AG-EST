import type {
  DataSource, Fact, Idea, JsonObject, JsonValue, RequestEnvelope, ResponseEnvelope
} from "../contracts/models.js";
import { invokeStrategist, type CoreStrategist } from "./strategist-adapter.js";

interface Rubric {
  rubrica_id: string;
  descripcion: string;
  criterios: { criterio_id: string; peso: number; regla_id: string; parametros: JsonObject; orden: number }[];
}

interface Evaluation {
  idea_id: Idea["id"];
  criterio_id: string;
  nota: 0 | 1 | 2;
  evidencia: Exclude<JsonValue, null>;
}

interface Correction {
  posicion: number;
  cambio: string | null;
  fact_ids: string[];
  resultado: string;
}

interface ExecutionTrace {
  invocacion_id: string;
  invocacion_anterior_id: string | null;
  reutiliza_invocacion_id: string | null;
  execution_id: string;
  iteration: RequestEnvelope["iteration"];
  business_profile_id: string;
  solicitud_original: string;
  input_recibido: RequestEnvelope;
  rubrica_id: string | null;
  started_at: string;
  finished_at: string | null;
  estado: "en_proceso" | ResponseEnvelope["status"];
  fuentes_consultadas: DataSource[];
  output_generado: ResponseEnvelope | null;
  evaluaciones: Evaluation[];
  correcciones: Correction[];
}

type Reservation =
  | { kind: "reply"; response: ResponseEnvelope }
  | { kind: "started"; trace: ExecutionTrace };

type FinishedTrace = ExecutionTrace & {
  estado: ResponseEnvelope["status"];
  finished_at: string;
  output_generado: ResponseEnvelope;
};

export interface Repository {
  beginExecution(request: RequestEnvelope): Promise<Reservation>;
  getActiveRubric(rubricId?: string): Promise<Rubric>;
  evaluateIdea(rubric: Rubric, idea: Idea["id"],
    evaluator: (ruleId: string, parameters: JsonObject) => Pick<Evaluation, "nota" | "evidencia">):
    { puntaje: number; evaluaciones: Evaluation[] };
  saveExecutionTrace(trace: FinishedTrace): Promise<void>;
  filterValidFacts?(facts: Fact[], referenceDateIso: string): { valid: Fact[]; expired: Fact[] };
  getExecutionHistory?(executionId: string): Promise<ExecutionTrace[]>;
}

export interface StrategistDependencies {
  trace: ExecutionTrace;
  getActiveRubric(): Promise<Rubric>;
  evaluateIdea: Repository["evaluateIdea"];
  history: Pick<Repository, "filterValidFacts" | "getExecutionHistory">;
}

export interface StrategyResult {
  response: ResponseEnvelope;
  evaluaciones: Evaluation[];
  correcciones: Correction[];
}

type ExecuteStrategist = (request: RequestEnvelope, deps: StrategistDependencies) => Promise<StrategyResult>;

export interface HttpDependencies {
  loadRepository(): Promise<Repository>;
  executeStrategist: ExecuteStrategist;
}

// Las rutas se resuelven al invocar. TypeScript puede compilar feat/api antes de integrar ambos módulos.
const repositoryModule = "../db/repository.js";
const strategistModule = "../core/strategist.js";

export const defaultDependencies: HttpDependencies = {
  loadRepository: () => import(repositoryModule),
  async executeStrategist(request, deps) {
    const { executeStrategist }: { executeStrategist: CoreStrategist } = await import(strategistModule);
    return invokeStrategist(executeStrategist, request, deps);
  }
};
