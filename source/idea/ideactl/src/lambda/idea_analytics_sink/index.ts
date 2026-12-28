import { createHash, createHmac } from "node:crypto";
import { request as httpsRequest } from "node:https";

/**
 * Kinesis sink for the analytics stream: every module writes its documents onto the stream and
 * this turns one batch into one SigV4-signed OpenSearch `_bulk` request.
 */

/** The two log lines this handler produces. */
export interface AnalyticsSinkLogger {
    info(message: string): void;
    error(message: string, error?: unknown): void;
}

/** One `_bulk` response, narrowed to what the summary line reads. */
export interface BulkResponse {
    status: number;
    body: string;
}

/** Credentials and region resolved fresh per request so renewed Lambda tokens take effect. */
export interface SigningCredentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    region: string;
}

/** The request the handler makes, injectable so unit tests stay offline. */
export type BulkRequest = (input: {
    url: string;
    body: string;
    headers: Record<string, string>;
}) => Promise<BulkResponse>;

export interface AnalyticsSinkDependencies {
    endpoint?: string;
    request?: BulkRequest;
    logger?: AnalyticsSinkLogger;
    /** Environment lookup used on every invocation so rotated Lambda credentials take effect. */
    env?: () => NodeJS.ProcessEnv;
    /** Clock used for SigV4 timestamps, injectable for deterministic tests. */
    now?: () => Date;
}

interface KinesisRecord {
    kinesis: { data: string };
}

export interface AnalyticsSinkEvent {
    Records: KinesisRecord[];
}

/** One decoded stream record. `entry` is absent on a delete. */
interface AnalyticsEntry {
    document_id: string;
    index_id: string;
    action: string;
    entry?: unknown;
    timestamp: number | string;
}

const CREATE_ENTRY = "CREATE_ENTRY";
const UPDATE_ENTRY = "UPDATE_ENTRY";
const CONTENT_TYPE = "application/x-ndjson";
const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";
const SIGV4_SERVICE = "es";
const SIGV4_TERMINATOR = "aws4_request";

function sha256Hex(data: Buffer | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
    return createHmac("sha256", key).update(data, "utf8").digest();
}

/** Read AWS signing credentials and region from the environment on each request. */
export function resolveSigningCredentials(env: NodeJS.ProcessEnv): SigningCredentials {
    const accessKeyId = env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey = env.AWS_SECRET_ACCESS_KEY ?? "";
    const sessionToken = env.AWS_SESSION_TOKEN;
    const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "";
    if (accessKeyId === "" || secretAccessKey === "") {
        throw new Error("AWS credentials are missing from the Lambda environment");
    }
    if (region === "") {
        throw new Error("AWS region is missing from the Lambda environment");
    }
    return {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken !== undefined && sessionToken !== "" ? { sessionToken } : {}),
        region,
    };
}

/** Build AWS Signature Version 4 headers for a `POST` request to OpenSearch. */
export function signOpenSearchPost(input: {
    url: string;
    body: Buffer;
    credentials: SigningCredentials;
    now: Date;
}): Record<string, string> {
    const parsed = new URL(input.url);
    const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(input.body);
    const canonicalUri = parsed.pathname === "" ? "/" : parsed.pathname;
    const queryEntries = [...parsed.searchParams.entries()].sort(([aKey, aVal], [bKey, bVal]) =>
        aKey === bKey ? (aVal < bVal ? -1 : aVal > bVal ? 1 : 0) : (aKey < bKey ? -1 : 1),
    );
    const canonicalQueryString = queryEntries
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join("&");

    const toSign: Array<[string, string]> = [
        ["content-type", CONTENT_TYPE],
        ["host", parsed.host],
        ["x-amz-content-sha256", payloadHash],
        ["x-amz-date", amzDate],
    ];
    if (input.credentials.sessionToken !== undefined) {
        toSign.push(["x-amz-security-token", input.credentials.sessionToken]);
    }
    toSign.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

    const canonicalHeaders = toSign.map(([name, value]) => `${name}:${value.trim()}\n`).join("");
    const signedHeaders = toSign.map(([name]) => name).join(";");
    const canonicalRequest = [
        "POST",
        canonicalUri,
        canonicalQueryString,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${input.credentials.region}/${SIGV4_SERVICE}/${SIGV4_TERMINATOR}`;
    const stringToSign = [
        SIGV4_ALGORITHM,
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, input.credentials.region);
    const kService = hmac(kRegion, SIGV4_SERVICE);
    const kSigning = hmac(kService, SIGV4_TERMINATOR);
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const headers: Record<string, string> = {
        "content-type": CONTENT_TYPE,
        "content-length": String(input.body.byteLength),
        host: parsed.host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        authorization: `${SIGV4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (input.credentials.sessionToken !== undefined) {
        headers["x-amz-security-token"] = input.credentials.sessionToken;
    }
    return headers;
}

const defaultLogger: AnalyticsSinkLogger = {
    info: (message: string): void => console.info(message),
    error: (message: string, error?: unknown): void =>
        console.error(message, error),
};

/** Compare two timestamps the way Python's `sorted` does, numbers or strings alike. */
function compareTimestamps(
    left: number | string,
    right: number | string,
): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

/** Decode one Kinesis record's base64 payload. */
export function decodeRecord(record: KinesisRecord): AnalyticsEntry {
    return JSON.parse(
        Buffer.from(record.kinesis.data, "base64").toString("utf8"),
    ) as AnalyticsEntry;
}

/**
 * The newline-delimited bulk body, oldest record first. The sort is stable, so two records
 * carrying the same timestamp keep the order the stream delivered them in.
 */
export function buildBulkBody(entries: readonly AnalyticsEntry[]): string {
    const lines: string[] = [];
    for (const entry of [...entries].sort((left, right) =>
        compareTimestamps(left.timestamp, right.timestamp),
    )) {
        const target = { _index: entry.index_id, _id: entry.document_id };
        if (entry.action === CREATE_ENTRY) {
            lines.push(JSON.stringify({ create: target }));
            lines.push(JSON.stringify(entry.entry));
        } else if (entry.action === UPDATE_ENTRY) {
            lines.push(JSON.stringify({ update: target }));
            lines.push(JSON.stringify({ doc: entry.entry, doc_as_upsert: true }));
        } else {
            lines.push(JSON.stringify({ delete: target }));
        }
    }
    // A bulk body ends with a newline; without it OpenSearch rejects the last action.
    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** `https://<host>/_bulk`, whether or not the configured endpoint carries a scheme. */
export function bulkUrl(endpoint: string): string {
    return `${endpoint.startsWith("https://") ? endpoint : `https://${endpoint}`}/_bulk`;
}

/** POST the SigV4-signed bulk body over TLS. */
const nativeRequest: BulkRequest = async ({ url, body, headers }) => {
    const payload = Buffer.from(body, "utf8");
    return new Promise<BulkResponse>((resolve, reject) => {
        const outgoing = httpsRequest(
            url,
            {
                method: "POST",
                headers,
            },
            (incoming) => {
                const chunks: Buffer[] = [];
                incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
                incoming.on("end", () =>
                    resolve({
                        status: incoming.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString("utf8"),
                    }),
                );
            },
        );
        outgoing.once("error", reject);
        outgoing.end(payload);
    });
};

/** One line naming what the domain did with the batch. */
function responseSummary(actions: number, response: BulkResponse): string {
    let errors: unknown = "unknown";
    let items: unknown = "unknown";
    try {
        const parsed = JSON.parse(response.body) as {
            errors?: unknown;
            items?: unknown[];
        };
        errors = parsed.errors;
        items = Array.isArray(parsed.items) ? parsed.items.length : "unknown";
    } catch {
        // a body that is not JSON is itself the summary
    }
    return `bulk request of ${actions} action(s): status ${response.status}, items ${String(items)}, errors ${String(errors)}`;
}

/** Build the sink handler with an injectable request function. */
export function createHandler(
    dependencies: AnalyticsSinkDependencies = {},
): (event: AnalyticsSinkEvent) => Promise<void> {
    const logger = dependencies.logger ?? defaultLogger;
    const post = dependencies.request ?? nativeRequest;
    const readEnv = dependencies.env ?? (() => process.env);
    const now = dependencies.now ?? (() => new Date());

    return async (event: AnalyticsSinkEvent): Promise<void> => {
        try {
            const entries = (event.Records ?? []).map(decodeRecord);
            const body = buildBulkBody(entries);
            if (body === "") {
                logger.info("no analytics records in this batch");
                return;
            }
            const env = readEnv();
            const endpoint =
                dependencies.endpoint ?? env.opensearch_endpoint ?? "";
            const url = bulkUrl(endpoint);
            const credentials = resolveSigningCredentials(env);
            const headers = signOpenSearchPost({
                url,
                body: Buffer.from(body, "utf8"),
                credentials,
                now: now(),
            });
            logger.info(responseSummary(entries.length, await post({ url, body, headers })));
        } catch (error: unknown) {
            // Never throw. A thrown error makes the stream event source retry the whole batch and
            // block the shard behind it until the records age out; the Python handler swallowed
            // for the same reason.
            logger.error(
                `error while processing analytics request: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }
    };
}

/** AWS Lambda entry point; stack configuration must use Handler index.handler. */
export const handler = createHandler();
