# Interoperabilidad de AG-EST v1.0

Los paquetes BP-001 y BP-002 proceden de los ejemplos de AG-CTX del Equipo 02. BP-001 usa una solicitud informativa de publicación inmediata. BP-002 conserva el paquete clínico del proveedor. El reloj del mock es el 11 de noviembre de 2026 en Caracas. Esa fecha permite reproducir la vigencia original de los hechos de precio y disponibilidad.

## Sesión A2

Inicia el servidor con `npx tsx mocks/server.ts` y envía JSON a `POST http://127.0.0.1:3001/webhook/ag-est-mock/invoke`. El puerto se puede fijar con `PORT`.

| Entrada | Comprobación |
| --- | --- |
| `request_bp001_retail.json` | `completed` con evidencia de retail. `response_completed_sample.json` muestra el sobre y el brief que consume AG-BOR. |
| `request_bp002_clinica.json` | `completed` por la misma ruta, con voz, hechos y restricciones clínicas. |
| Copia de BP-001 con `execution_id: "A2-EST-003"` y `user_request: "haz un post"` | `needs_info` con la pregunta de `response_needs_info_sample.json`. |
| Copia de BP-001 con `execution_id: "A2-EST-004"` y el campo `step` eliminado | `failed/INVALID_INPUT` con `retryable: false`, como en `response_failed_sample.json`. |
| `request_iteration2_rejected.json` después de BP-001 en el mismo proceso | `completed` con la misma correlación y un brief que prioriza la ficha visual pedida por AG-AUD. |

El simulador genera títulos deterministas y mantiene el antecedente de auditoría en memoria. Para AG-ORQ, el mapeo de entrada es `AG-CTX.output.context_pack → AG-EST.input.context_pack`. En `completed`, AG-BOR consume `output.brief` y la identidad visual del mismo paquete. En `needs_info`, AG-ORQ consume `output.missing_info`.

## Matriz A3

```powershell
npm ci
npm run typecheck
npx tsx --test tests/*.test.ts
```

TC-08 y TC-09 ejecutan el adaptador HTTP local. TC-12 usa los cuatro validadores compartidos. Los demás casos de la matriz se reproducen con el simulador. `tests/core.test.ts` ejecuta además el estratega cuando `core/strategist.ts` está presente, con reloj fijo, OpenRouter simulado y trazas en memoria. Para probar un checkout separado, configura `AG_EST_CORE_CHECKOUT` con su ruta raíz y ejecuta la suite desde este checkout.

La prueba opcional de LLM real envía una solicitud sintética con fechas del día a un despliegue de AG-EST con el proveedor y la persistencia configurados.

```powershell
$env:RUN_LIVE_LLM = 'true'
$env:AG_EST_LIVE_URL = 'https://<servicio>/webhook/ag-est/invoke'
npx tsx --test tests/live.test.ts
```
