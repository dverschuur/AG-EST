# Despliegue de AG-EST en Render

El contenedor inicia n8n y el servicio TypeScript. El adaptador público solo enruta los tres webhooks de AG-EST. n8n y el servicio interno escuchan en loopback. La ruta real usa el núcleo y la persistencia de PostgreSQL. La ruta mock utiliza el contexto del fixture con fecha operativa del 11 de noviembre de 2026.

## Preparar las cuentas

1. En Neon, prepara una base para AG-EST. Si es nueva, aplica `db/schema.sql` y luego `db/seed_criteria.sql` con `psql -v ON_ERROR_STOP=1`. Si el esquema ya existe, comprueba que contenga la rúbrica activa y sus cuatro criterios.
2. En OpenRouter, crea una clave para el servicio y selecciona un modelo que acepte `response_format: json_schema`. Configura estos valores en Render junto con `DATABASE_URL` y `N8N_ENCRYPTION_KEY`. Usa `.env.example` como lista. Para generar la clave de cifrado puedes usar `openssl rand -hex 32`.
3. En Render, crea un *Web Service* conectado a la rama del repositorio que contenga el `Dockerfile` de raíz. Selecciona *Docker* y configura `/webhook/ag-est/health` como *Health Check Path*. Conserva la configuración de `PORT` de Render.
4. Cuando el servicio aparezca como *Live*, prueba el health y el mock. Luego envía a la ruta real una solicitud sintética con contexto vigente. Comparte con AG-ORQ la URL HTTPS y las tres rutas. El timeout de registro propuesto para invocaciones en caliente es de 45 segundos.

| Método | Ruta |
| --- | --- |
| GET | `/webhook/ag-est/health` |
| POST | `/webhook/ag-est-mock/invoke` |
| POST | `/webhook/ag-est/invoke` |

Los workflows se importan y publican en cada arranque. SQLite aloja la configuración local de n8n y las trazas de estrategia se conservan en Neon. La corrección de los ejemplos del mock requiere que la invocación inicial y la revisión lleguen a la misma instancia activa.

## Arranque local con Docker

```powershell
docker build -t ag-est .
docker run --rm --env-file .env -p 127.0.0.1:3000:10000 -e PORT=10000 ag-est
```

Para probar el mock sin Neon ni OpenRouter, solo hace falta `N8N_ENCRYPTION_KEY`. Ejecuta la comprobación desde otra terminal.

```powershell
Invoke-RestMethod http://127.0.0.1:3000/webhook/ag-est/health
Invoke-RestMethod -Method Post -ContentType application/json -InFile mocks/request_bp002_clinica.json -Uri http://127.0.0.1:3000/webhook/ag-est-mock/invoke
```
