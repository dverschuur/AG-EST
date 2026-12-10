const text = { type: "string" };
const index = { type: "integer" };
const list = (items: object) => ({ type: "array", items });
const choice = (values: readonly (string | number)[]) => ({
  type: typeof values[0] === "number" ? "integer" : "string", enum: values
});
const object = (properties: Record<string, object>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false
});

export const angles = {
  pregunta: "Pregunta orientadora",
  explicacion: "Explicación",
  invitacion: "Invitación",
  guia: "Guía",
  anuncio: "Anuncio"
};
export const compositions = {
  ficha: "ficha informativa",
  pregunta_respuesta: "pregunta y respuesta",
  lista: "lista visual",
  dato_central: "dato central",
  secuencia: "secuencia gráfica"
};
export const callsToAction = {
  conocer: "Conozca más.",
  consultar: "Consulte para más información.",
  informarse: "Infórmese sobre el tema."
};
export const correctionFields = [
  "angulo", "composicion", "objetivo", "audiencia", "enfoque_audiencia", "formato", "cta", "evidencia"
] as const;

export interface Candidate {
  angulo: keyof typeof angles;
  composicion: keyof typeof compositions;
  objetivo: number;
  audiencia: number;
  enfoque_audiencia: { campo: string; valor: string } | null;
  evaluaciones: { criterio_id: string; nota: 0 | 1 | 2 }[];
  justificacion_estrategica: { fact_ids: string[] };
  brief: {
    tipo_pieza: "imagen_unica";
    formato: "1:1" | "4:5";
    tema: number;
    cta: keyof typeof callsToAction;
    fact_ids: string[];
  };
  correcciones: { posicion: number; campos: (typeof correctionFields)[number][]; fact_ids: string[] }[];
}

export interface ModelOutput {
  status: "completed" | "needs_info";
  missing_info: string[];
  objetivos_pertinentes: number[];
  ideas: Candidate[];
}

const schemaWithIndices = (objective: object, audience: object, topic: object) => object({
  status: choice(["completed", "needs_info"]),
  missing_info: list(text),
  objetivos_pertinentes: list(objective),
  ideas: list(object({
    angulo: choice(Object.keys(angles)),
    composicion: choice(Object.keys(compositions)),
    objetivo: { ...objective, description: "Usa un índice incluido en objetivos_pertinentes." },
    audiencia: audience,
    enfoque_audiencia: { anyOf: [object({ campo: text, valor: text }), { type: "null" }] },
    evaluaciones: list(object({ criterio_id: text, nota: choice([0, 1, 2]) })),
    justificacion_estrategica: object({ fact_ids: list(text) }),
    brief: object({
      tipo_pieza: choice(["imagen_unica"]),
      formato: choice(["1:1", "4:5"]),
      tema: topic,
      cta: choice(Object.keys(callsToAction)),
      fact_ids: list(text)
    }),
    correcciones: list(object({
      posicion: index,
      campos: list(choice(correctionFields)),
      fact_ids: list(text)
    }))
  }))
});

export const strategySchema = schemaWithIndices(index, index, index);

export function authorizedStrategySchema(objectiveIndices: number[], audienceIndices: number[], topicIndices: number[]) {
  return schemaWithIndices(choice(objectiveIndices), choice(audienceIndices), choice(topicIndices));
}
