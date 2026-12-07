/** Tipos de intercambio. Los datos JSON externos pasan siempre por los esquemas. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue | undefined }
type ObjectWith<T> = JsonObject & T;

export interface Fact extends JsonObject {
  id: string;
  texto: string;
  fuente: ObjectWith<{ tabla: string; ref: string; campo?: string }>;
  vigencia: ObjectWith<{ desde: string | null; hasta: string | null }>;
  tipo?: string;
  unidad?: string;
}
export interface Gap extends JsonObject {
  codigo: string;
  detalle: string;
  bloqueante: boolean;
  campo?: string;
}
type Motivo = "VENCIDA" | "FUTURA" | "INACTIVA" | "SIN_DISPONIBILIDAD" | "NO_PUBLICABLE";
export interface ContextPack extends JsonObject {
  empresa: ObjectWith<{ nombre: string }>;
  industria: string;
  objetivos: ObjectWith<{ texto: string; objetivo_id?: string; prioridad?: number; fact_ids?: string[] }>[];
  items_foco: ObjectWith<{ item_id: string; nombre: string; disponible: true; fact_ids: string[] }>[];
  promociones_vigentes: ObjectWith<{
    promo_id: string; descripcion: string; vigente_desde: string; vigente_hasta: string; fact_ids: string[]
  }>[];
  audiencia: ObjectWith<{ audiencia_id?: string; nombre?: string; intereses?: string[]; necesidades?: string[] }>[];
  tono: JsonObject | null;
  restricciones: ObjectWith<{ no_vigentes?: ObjectWith<{ ref: string; motivo: Motivo }>[] }>;
  facts: Fact[];
  gaps: Gap[];
  identidad_visual?: JsonObject | null;
  calendario?: JsonValue[];
  business_profile_id?: string;
  profile_version?: string;
  fecha_referencia?: string | null;
  interpretacion_solicitud?: JsonObject;
}

type Hallazgo = string | JsonObject;
interface RequestBase {
  contract_version: "1.0";
  execution_id: string;
  step: number;
  agent_id: "AG-EST";
  business_profile_id: string;
  user_request: string;
  sent_at: string;
}
export type RequestEnvelope = RequestBase & (
  | { iteration: 1; input: { context_pack: ContextPack; hallazgos: [] } }
  | { iteration: 2 | 3; input: { context_pack: ContextPack; hallazgos: [Hallazgo, ...Hallazgo[]] } }
);

type Formato = "1:1" | "4:5";
export interface Idea {
  id: "I1" | "I2" | "I3";
  titulo: string;
  objetivo: string;
  audiencia: string;
  formato: Formato;
  puntaje: number;
  fact_ids: [string, ...string[]];
}
export interface Brief {
  tipo_pieza: "imagen_unica";
  formato: Formato;
  mensaje_clave: string;
  cta: string;
  tono: JsonObject;
  restricciones: JsonObject;
  fact_ids: [string, ...string[]];
}
export interface BriefOutput {
  ideas: [Idea, Idea, Idea];
  idea_seleccionada: Idea;
  justificacion_estrategica: string;
  brief: Brief;
}

export interface DataSource extends JsonObject {
  source: string;
  ref: string;
  fact_ids: string[];
}
export interface ContractError {
  code: "TIMEOUT" | "INVALID_INPUT" | "DATA_NOT_FOUND" | "LLM_ERROR" | "EXTERNAL_API_ERROR";
  message: string;
  retryable: boolean;
}
interface ResponseBase {
  contract_version: "1.0";
  execution_id: string;
  agent_id: "AG-EST";
  data_sources: DataSource[];
  warnings: string[];
  started_at: string;
  finished_at: string;
}
export type ResponseEnvelope = ResponseBase & (
  | { status: "completed"; output: BriefOutput; data_sources: [DataSource, ...DataSource[]]; error: null }
  | { status: "needs_info"; output: { missing_info: [string, ...string[]] }; error: null }
  | { status: "failed"; output: null; error: ContractError }
);
