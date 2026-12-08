import { createServer, type IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateResponseEnvelope } from "../contracts/validate.js";
import { createStrategyMock } from "./strategy.js";

export const mockInvokePath = "/webhook/ag-est-mock/invoke";

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
}

export function createMockServer(strategy = createStrategyMock()) {
  return createServer(async (request, response) => {
    if (request.method !== "POST" || request.url?.split("?")[0] !== mockInvokePath) {
      response.writeHead(404).end();
      return;
    }

    try {
      const result = await strategy.invoke(await readJson(request));
      if (!validateResponseEnvelope(result)) throw new Error("Sobre de mock incompatible con v1.0");
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(result));
    } catch (error) {
      response.destroy(error instanceof Error ? error : undefined);
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3001);
  const server = createMockServer();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address ? address.port : port;
    console.log(`Mock A2 en http://127.0.0.1:${listeningPort}${mockInvokePath}`);
  });
}
