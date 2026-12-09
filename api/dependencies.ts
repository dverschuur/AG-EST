import type { RequestEnvelope, ResponseEnvelope } from "../contracts/models.js";
import { createPostgresStrategistDependencies, executeStrategist } from "../core/strategist.js";
import { recordInvalidInput } from "../db/repository.js";

export interface HttpDependencies {
  executeStrategist(request: RequestEnvelope): Promise<ResponseEnvelope>;
  recordInvalidInput: typeof recordInvalidInput;
}

const strategist = createPostgresStrategistDependencies();

export const defaultDependencies: HttpDependencies = {
  executeStrategist: request => executeStrategist(request, strategist),
  recordInvalidInput
};
