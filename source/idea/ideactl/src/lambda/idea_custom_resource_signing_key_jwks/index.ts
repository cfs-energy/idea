import { createHash, createHmac, createPublicKey } from "node:crypto";
import type {
    CfnHandlerResult,
    CfnLogger,
    CfnResourceContext,
    CfnResourceEvent,
    CfnResponseSender,
    JsonValue,
} from "../commons/cfn-response.ts";
import { errorMessage, eventForLog, wrapCfnHandler } from "../commons/cfn-response.ts";

/** Resource properties supplied by `Custom::SigningKeyJwks`. */
export type SigningKeyJwksProperties = Record<string, JsonValue> & {
    KeyId?: string | null;
    Region?: string | null;
    UrlSuffix?: string | null;
    ExistingPublicKeys?: string | null;
};

export type SigningKeyJwksEvent = CfnResourceEvent<SigningKeyJwksProperties>;

/** Public JWK entry written into `identity-provider.idea.public_keys`. */
export interface RsaPublicJwk {
    kty: "RSA";
    kid: string;
    use: "sig";
    alg: "RS256";
    n: string;
    e: string;
}

/** Result returned by KMS GetPublicKey. */
export interface KmsPublicKeyResult {
    keyId: string;
    publicKeyDer: Buffer;
}

/** Injectable collaborators for unit tests and the Lambda entry point. */
export interface SigningKeyJwksDependencies {
    getPublicKey?: (keyId: string, region: string, urlSuffix: string) => Promise<KmsPublicKeyResult>;
    logger?: CfnLogger;
    responseSender?: CfnResponseSender;
}

const defaultLogger: CfnLogger = {
    info: (message: string): void => console.info(message),
    error: (message: string, error?: unknown): void => console.error(message, error),
};

/** Compute a SHA-256 hex digest of a UTF-8 string. */
function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Compute an HMAC-SHA256 digest. */
function hmacSha256(key: Buffer | string, value: string): Buffer {
    return createHmac("sha256", key).update(value, "utf8").digest();
}

/** Extract the bare KMS key id from either a key ARN or raw key id. */
export function keyIdFromArn(keyId: string): string {
    const marker = ":key/";
    const index = keyId.lastIndexOf(marker);
    return index >= 0 ? keyId.slice(index + marker.length) : keyId;
}

/** Convert a DER-encoded SPKI RSA public key into an RS256 JWK. */
export function derPublicKeyToRsaJwk(publicKeyDer: Buffer, keyId: string): RsaPublicJwk {
    const key = createPublicKey({ key: publicKeyDer, format: "der", type: "spki" });
    const exported = key.export({ format: "jwk" });
    if (exported.kty !== "RSA" || typeof exported.n !== "string" || typeof exported.e !== "string") {
        throw new Error(`expected an RSA public key for ${keyId}`);
    }
    return {
        kty: "RSA",
        kid: keyIdFromArn(keyId),
        use: "sig",
        alg: "RS256",
        n: exported.n,
        e: exported.e,
    };
}

/** Preserve other keys from an existing JWKS JSON string so key rotation keeps prior keys valid. */
export function mergeJwks(activeKey: RsaPublicJwk, existingPublicKeys?: string | null): string {
    const keys: Array<Record<string, unknown>> = [{ ...activeKey }];
    if (typeof existingPublicKeys === "string" && existingPublicKeys.trim() !== "") {
        try {
            const parsed = JSON.parse(existingPublicKeys) as { keys?: unknown };
            if (Array.isArray(parsed.keys)) {
                for (const entry of parsed.keys) {
                    if (
                        entry !== null &&
                        typeof entry === "object" &&
                        !Array.isArray(entry) &&
                        typeof (entry as Record<string, unknown>).kid === "string" &&
                        (entry as Record<string, unknown>).kid !== activeKey.kid
                    ) {
                        keys.push(entry as Record<string, unknown>);
                    }
                }
            }
        } catch {
            // Ignore malformed prior state and publish the active key alone.
        }
    }
    return JSON.stringify({ keys });
}

/** Call AWS KMS GetPublicKey with SigV4 using Node built-ins (no extra SDK dependency). */
export async function fetchKmsPublicKey(
    keyId: string,
    region: string,
    urlSuffix: string,
): Promise<KmsPublicKeyResult> {
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    const sessionToken = process.env.AWS_SESSION_TOKEN;
    if (!accessKeyId || !secretAccessKey) {
        throw new Error("AWS credentials are not set in the Lambda environment");
    }

    const host = `kms.${region}.${urlSuffix}`;
    const body = JSON.stringify({ KeyId: keyId });
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);
    const target = "TrentService.GetPublicKey";

    const headers: Record<string, string> = {
        "content-type": "application/x-amz-json-1.1",
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        "x-amz-target": target,
    };
    if (sessionToken) {
        headers["x-amz-security-token"] = sessionToken;
    }

    const headerKeys = Object.keys(headers).sort();
    const canonicalHeaders = headerKeys.map((name) => `${name}:${headers[name]}\n`).join("");
    const signedHeaders = headerKeys.join(";");
    const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, payloadHash].join("\n");

    const credentialScope = `${dateStamp}/${region}/kms/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "kms");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = hmacSha256(kSigning, stringToSign).toString("hex");
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const response = await fetch(`https://${host}/`, {
        method: "POST",
        headers,
        body,
    });
    const text = await response.text();
    if (!response.ok) {
        throw new Error(`kms:GetPublicKey failed (${response.status}): ${text}`);
    }
    const parsed = JSON.parse(text) as { KeyId?: unknown; PublicKey?: unknown };
    if (typeof parsed.PublicKey !== "string" || parsed.PublicKey.length === 0) {
        throw new Error("kms:GetPublicKey response did not contain PublicKey");
    }
    return {
        keyId: typeof parsed.KeyId === "string" && parsed.KeyId.length > 0 ? parsed.KeyId : keyId,
        publicKeyDer: Buffer.from(parsed.PublicKey, "base64"),
    };
}

/** Build the signing-key JWKS custom-resource handler. */
export function createHandler(
    dependencies: SigningKeyJwksDependencies = {},
): (event: SigningKeyJwksEvent, context: CfnResourceContext) => Promise<void> {
    const logger = dependencies.logger ?? defaultLogger;
    const getPublicKey = dependencies.getPublicKey ?? fetchKmsPublicKey;

    return wrapCfnHandler(
        async (event: SigningKeyJwksEvent): Promise<CfnHandlerResult> => {
            logger.info(`ReceivedEvent: ${eventForLog(event)}`);
            if (event.RequestType === "Delete") {
                return {
                    physicalResourceId: event.PhysicalResourceId ?? "signing-key-jwks",
                    data: {},
                };
            }
            const keyId = event.ResourceProperties.KeyId;
            if (typeof keyId !== "string" || keyId.trim() === "") {
                throw new Error("KeyId is required");
            }
            const region =
                typeof event.ResourceProperties.Region === "string" && event.ResourceProperties.Region.trim() !== ""
                    ? event.ResourceProperties.Region.trim()
                    : process.env.AWS_REGION;
            if (!region) {
                throw new Error("Region is required");
            }
            const urlSuffix =
                typeof event.ResourceProperties.UrlSuffix === "string" &&
                event.ResourceProperties.UrlSuffix.trim() !== ""
                    ? event.ResourceProperties.UrlSuffix.trim()
                    : "amazonaws.com";

            const result = await getPublicKey(keyId.trim(), region, urlSuffix);
            const activeJwk = derPublicKeyToRsaJwk(result.publicKeyDer, result.keyId);
            const publicKeys = mergeJwks(activeJwk, event.ResourceProperties.ExistingPublicKeys);
            return {
                physicalResourceId: activeJwk.kid,
                data: {
                    KeyId: activeJwk.kid,
                    PublicKeys: publicKeys,
                },
            };
        },
        {
            errorMessage: (error: unknown, event: SigningKeyJwksEvent): string =>
                `failed to ${event.RequestType} signing key JWKS: ${errorMessage(error)}`,
            failureReason: (error: unknown, event: SigningKeyJwksEvent): string =>
                `failed to ${event.RequestType} signing key JWKS: ${errorMessage(error)}`,
            logger,
            responseSender: dependencies.responseSender,
        },
    );
}

/** AWS Lambda entry point; stack configuration must use Handler index.handler. */
export const handler = createHandler();
