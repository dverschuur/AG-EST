# AG-EST · límites de escritura

Esta raíz pertenece al Equipo 05 de la Sección 01. La especificación funcional es [el Plan Maestro](docs/plan_maestro.md). Los contratos públicos v1.0 viven en `contracts/`.

| Propietario | Rutas de escritura exclusivas |
| --- | --- |
| Agente Datos | `db/` |
| Agente IA/Lógica | `core/`, `prompts/` |
| Agente API | `api/` |
| Agente QA/Mocks | `tests/`, `mocks/` |

Cada agente puede leer el proyecto completo y solo puede escribir en sus rutas. Los archivos de raíz, la configuración compartida y `docs/` quedan a cargo de coordinación. **Modificar cualquier archivo de `contracts/` requiere aprobación explícita**, incluso un tipo, una referencia o una marca `TODO_A2_CONTRACT`. Si surge una discrepancia, comunicar a coordinación el campo y un ejemplo antes de cambiar el contrato. Consumir los validadores y tipos compartidos desde sus rutas originales.

La Fase 0 cubre contratos, DDL, configuración y transporte provisional. Las implementaciones de generación, puntuación, prompts, auditoría en ejecución y batería de pruebas corresponden a fases posteriores.

## Arranque del esqueleto

Desde esta raíz, con Node.js 22.16 o superior, ejecutar `npm ci`, `npm run typecheck`, `npm run build` y `npm start`. El adaptador usa `PORT` o el puerto 3000. Para comprobar el estado, consultar `GET /health`. La ruta registrada de la sección es `GET /webhook/ag-est/health`.

Tanto `POST /invoke` como `POST /webhook/ag-est/invoke` validan el JSON. Una entrada válida recibe HTTP 200 con `failed/DATA_NOT_FOUND`, `retryable: false` y una advertencia que identifica el stub. Una entrada inválida recibe `failed/INVALID_INPUT`. Las credenciales de Neon, OpenRouter y n8n se reservan para la integración posterior.

Aplicar `db/schema.sql` a una base PostgreSQL vacía y después `db/seed_criteria.sql` con `psql -v ON_ERROR_STOP=1`. El archivo `contracts/ag-est.schema.json` mantiene los puntos de entrada del Plan Maestro. `contracts/validate.ts` registra los esquemas locales y exporta los cuatro validadores.
