/**
 * Unit tests for the signing-key JWKS custom-resource Lambda handler.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, test } from "node:test";

import type { CfnResourceContext, CfnResponse } from "../../src/lambda/commons/cfn-response.ts";
import {
  createHandler,
  derPublicKeyToRsaJwk,
  keyIdFromArn,
  mergeJwks,
  type SigningKeyJwksEvent,
  type SigningKeyJwksProperties,
} from "../../src/lambda/idea_custom_resource_signing_key_jwks/index.ts";

/** Builds a minimal CloudFormation custom resource event for testing. */
function makeEvent(
  requestType: SigningKeyJwksEvent["RequestType"],
  properties: SigningKeyJwksProperties,
): SigningKeyJwksEvent {
  return {
    RequestType: requestType,
    ResponseURL: "https://cfn-response.example.invalid/upload",
    StackId: "arn:aws:cloudformation:us-east-2:123456789012:stack/idea-sample-identity-provider/1",
    RequestId: "req-1",
    LogicalResourceId: "ideatokensigningkeyjwks",
    PhysicalResourceId: requestType === "Create" ? undefined : "idea-signing-key-jwks-key-1",
    ResourceProperties: properties,
  };
}

/** Builds a minimal Lambda context object for handler invocations. */
function makeContext(): CfnResourceContext {
  return { logStreamName: "test-stream" };
}

describe("idea_custom_resource_signing_key_jwks", () => {
  test("extracts bare key IDs from KMS key ARNs", () => {
    assert.equal(
      keyIdFromArn("arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555"),
      "11111111-2222-3333-4444-555555555555",
    );
    assert.equal(keyIdFromArn("plain-key-id"), "plain-key-id");
  });

  test("converts an RSA SPKI DER public key into an RS256 JWK", () => {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const jwk = derPublicKeyToRsaJwk(spkiDer, "arn:aws:kms:us-east-2:123456789012:key/key-abc");

    assert.equal(jwk.kty, "RSA");
    assert.equal(jwk.kid, "key-abc");
    assert.equal(jwk.use, "sig");
    assert.equal(jwk.alg, "RS256");
    assert.ok(jwk.n.length > 100);
    assert.equal(jwk.e, "AQAB");
  });

  test("preserves prior signing keys during rotation and places the active key first", () => {
    const active = {
      kty: "RSA" as const,
      kid: "key-2",
      use: "sig" as const,
      alg: "RS256" as const,
      n: "new-n",
      e: "AQAB",
    };
    const existing = JSON.stringify({
      keys: [
        { kty: "RSA", kid: "key-1", use: "sig", alg: "RS256", n: "old-n", e: "AQAB" },
        { kty: "RSA", kid: "key-2", use: "sig", alg: "RS256", n: "stale-n", e: "AQAB" },
      ],
    });
    const merged = JSON.parse(mergeJwks(active, existing)) as {
      keys: Array<{ kid: string; n: string }>;
    };
    assert.deepEqual(
      merged.keys.map((entry) => [entry.kid, entry.n]),
      [
        ["key-2", "new-n"],
        ["key-1", "old-n"],
      ],
    );
  });

  test("returns PublicKeys JSON on Update and preserves existing keys", async () => {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const responses: CfnResponse[] = [];
    const handler = createHandler({
      getPublicKey: async (keyId) => ({ keyId, publicKeyDer: spkiDer }),
      responseSender: async (response) => {
        responses.push(response);
      },
      logger: { info: () => {}, error: () => {} },
    });
    const prior = JSON.stringify({
      keys: [{ kty: "RSA", kid: "prev-key", use: "sig", alg: "RS256", n: "prior-n", e: "AQAB" }],
    });

    await handler(
      makeEvent("Update", {
        KeyId: "arn:aws:kms:us-east-2:123456789012:key/curr-key",
        Region: "us-east-2",
        UrlSuffix: "amazonaws.com",
        ExistingPublicKeys: prior,
      }),
      makeContext(),
    );

    assert.equal(responses.length, 1);
    const res = responses[0];
    assert.ok(res);
    assert.equal(res.status, "SUCCESS");
    assert.equal(res.data?.KeyId, "curr-key");
    const parsed = JSON.parse(String(res.data?.PublicKeys)) as { keys: Array<{ kid: string }> };
    assert.deepEqual(
      parsed.keys.map((entry) => entry.kid),
      ["curr-key", "prev-key"],
    );
  });

  test("succeeds as a no-op on Delete without calling KMS", async () => {
    const responses: CfnResponse[] = [];
    let calledKms = false;
    const handler = createHandler({
      getPublicKey: async (keyId) => {
        calledKms = true;
        return { keyId, publicKeyDer: Buffer.alloc(0) };
      },
      responseSender: async (response) => {
        responses.push(response);
      },
      logger: { info: () => {}, error: () => {} },
    });

    await handler(makeEvent("Delete", {}), makeContext());
    assert.equal(calledKms, false);
    assert.equal(responses[0]?.status, "SUCCESS");
  });

  test("reports FAILED when KeyId is missing or the key is not RSA", async () => {
    const responses: CfnResponse[] = [];
    const ecKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
      format: "der",
      type: "spki",
    });
    const handler = createHandler({
      getPublicKey: async (keyId) => ({ keyId, publicKeyDer: ecKey }),
      responseSender: async (response) => {
        responses.push(response);
      },
      logger: { info: () => {}, error: () => {} },
    });

    await handler(makeEvent("Create", {}), makeContext());
    await handler(makeEvent("Create", { KeyId: "ec-key", Region: "us-east-2" }), makeContext());

    assert.equal(responses.length, 2);
    assert.equal(responses[0]?.status, "FAILED");
    assert.match(responses[0]?.reason ?? "", /KeyId/);
    assert.equal(responses[1]?.status, "FAILED");
    assert.match(responses[1]?.reason ?? "", /RSA/);
  });
});
