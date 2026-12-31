/**
 * Start the local DynamoDB emulator, the amazon/dynamodb-local image, in Docker.
 *
 * The upgrade merge rules depend on GetItem existence, typed attributes, and
 * prefix deletes. An in-process fake is not a substitute.
 */

import { spawnSync } from "node:child_process";
import net from "node:net";

import { DynamoDBClient, ListTablesCommand } from "@aws-sdk/client-dynamodb";

import { requiredService } from "../support/fixtures.ts";

// DynamoDB Local 3.3.2 (its own JVM, so the host needs none); pinned like the JAR it replaced
export const DDB_IMAGE = "amazon/dynamodb-local@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86";
const DOCKER_SETUP = `docker run --rm -p 8000:8000 ${DDB_IMAGE}, then set DDB_LOCAL_ENDPOINT=http://127.0.0.1:8000`;

export interface LocalEmulator {
  endpoint: string;
  how: string;
  stop: () => void;
}

/** Return a free TCP port on loopback. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate a loopback port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

/** Wait for a successful DynamoDB operation, including during a slow JVM startup. */
export async function waitForDynamoDb(
  endpoint: string,
  timeoutMs = 90_000,
  startupFailure: () => string | undefined = () => undefined,
): Promise<void> {
  const client = new DynamoDBClient({
    endpoint,
    region: "us-east-2",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 1000, requestTimeout: 2000 },
  });
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  try {
    while (Date.now() < deadline) {
      const failure = startupFailure();
      if (failure !== undefined) throw new Error(failure);
      try {
        await client.send(new ListTablesCommand({ Limit: 1 }), {
          abortSignal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now()))),
        });
        return;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`DynamoDB readiness exceeded ${timeoutMs}ms at ${endpoint}: ${String(lastError)}`);
  } finally {
    client.destroy();
  }
}

/** True when a Docker daemon answers. */
export function dockerAvailable(): boolean {
  return spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore" }).status === 0;
}

/** Start DynamoDB Local in Docker on a free port, or attach to DDB_LOCAL_ENDPOINT. */
export async function startDynamoDbLocal(): Promise<LocalEmulator> {
  const existing = process.env["DDB_LOCAL_ENDPOINT"];
  if (existing !== undefined && existing !== "") {
    await waitForDynamoDb(existing);
    return { endpoint: existing, how: "DDB_LOCAL_ENDPOINT", stop: () => {} };
  }
  if (!dockerAvailable()) return requiredService("local database emulator", DOCKER_SETUP);

  const port = await freePort();
  const name = `ideactl-ddb-${process.pid}-${port}`;
  const run = spawnSync("docker", ["run", "-d", "--rm", "--name", name, "-p", `127.0.0.1:${port}:8000`, DDB_IMAGE], { encoding: "utf8" });
  if (run.status !== 0) return requiredService("local database emulator", `${DOCKER_SETUP}\n${run.stderr}`);
  const stop = (): void => { spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" }); };
  process.once("exit", stop);
  try {
    await waitForDynamoDb(`http://127.0.0.1:${port}`, 90_000, () => {
      const state = spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], { encoding: "utf8" });
      return state.status === 0 && state.stdout.trim() === "true" ? undefined : `DynamoDB container ${name} stopped`;
    });
  } catch (error) {
    stop();
    throw error;
  }
  return { endpoint: `http://127.0.0.1:${port}`, how: `docker ${DDB_IMAGE}`, stop };
}
