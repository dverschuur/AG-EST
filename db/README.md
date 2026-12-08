# Persistencia de AG-EST

Configurar `DATABASE_URL` y aplicar `schema.sql` y `seed_criteria.sql` a una base vacía. La configuración TypeScript del worktree omite la carpeta `db/`. Desde la raíz, `npx tsc -p db/tsconfig.json` genera el módulo `dist/db/repository.js`.

## Ciclo de una invocación

1. Pasar el `RequestEnvelope` a `beginExecution` antes de generar ideas. Si devuelve `kind: "reply"`, entregar ese sobre. Si devuelve `kind: "started"`, conservar su `trace` y usar su `started_at` en la respuesta. La reserva predeterminada dura 45 segundos y admite la opción `leaseMs`.
2. Leer `getActiveRubric()` y pasar la rúbrica a `evaluateIdea` para cada propuesta. Su callback recibe el identificador de la regla y sus parámetros de PostgreSQL, y devuelve la nota y la evidencia que la sustenta. El resultado contiene el puntaje y las evaluaciones que se guardan con el sobre.
3. Para una corrección completada, aportar un registro por posición de `input.hallazgos`, con el cambio, los IDs de hechos y el resultado. El repositorio guarda el hallazgo original de esa posición.
4. Confirmar la traza antes de entregar la respuesta al llamador.

```ts
await saveExecutionTrace({
  ...trace,
  estado: response.status,
  finished_at: response.finished_at,
  output_generado: response,
  fuentes_consultadas: response.data_sources,
  evaluaciones,
  correcciones,
});
```

`getExecutionHistory(executionId)` devuelve las recepciones ordenadas por iteración e inicio. Cada reenvío confirmado enlaza al intento original mediante `reutiliza_invocacion_id`. Las horas del registro corresponden a esa recepción y el sobre conserva las horas de la generación original.

## Comprobación con PostgreSQL 18

Con `DATABASE_URL` apuntando a una base de pruebas con la semilla cargada, ejecutar `node db/check-seed.mjs` después de compilar. El script crea una ejecución `DB-CHECK-<uuid>` y deja sus filas disponibles para inspección. Verifica las ocho tablas, los límites de vigencia, la selección, la reutilización, la reversión de una corrección incompleta y el relevo de una reserva vencida.
