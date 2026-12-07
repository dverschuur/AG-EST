import { createRequire } from "node:module";
import { Ajv2020 } from "ajv/dist/2020.js";
import contract from "./ag-est.schema.json" with { type: "json" };
import supplier from "./ag-ctx.response.schema.json" with { type: "json" };
import shared from "./shared.schema.json" with { type: "json" };
import context from "./context_pack.schema.json" with { type: "json" };
import request from "./request_envelope.schema.json" with { type: "json" };
import brief from "./brief_output.schema.json" with { type: "json" };
import response from "./response_envelope.schema.json" with { type: "json" };
import type { BriefOutput, ContextPack, RequestEnvelope, ResponseEnvelope } from "./models.js";

const addFormats: typeof import("ajv-formats").default = createRequire(import.meta.url)("ajv-formats");
// El esquema del productor declara tipos en esquemas padre o referenciados.
const ajv = new Ajv2020({ strictTypes: false, strictRequired: false, ownProperties: true });
addFormats(ajv, { mode: "full" });
ajv.addSchema([supplier, shared, context, request, brief, response, contract]);

// Compilar al arrancar para detectar referencias rotas antes de servir tráfico.
export const validateContextPack = ajv.compile<ContextPack>(context);
export const validateRequestEnvelope = ajv.compile<RequestEnvelope>(request);
export const validateBriefOutput = ajv.compile<BriefOutput>(brief);
export const validateResponseEnvelope = ajv.compile<ResponseEnvelope>(response);
