import assert from "node:assert/strict";
import test from "node:test";

import { challengeAnswer, createHandler, type ChallengeEvent } from "../../src/lambda/idea_sso_challenge/index.ts";

const KEY = "k".repeat(64);
// Called as the Lambda runtime calls it: a context and a callback follow the event.
const invoke = createHandler(async () => KEY) as (...args: unknown[]) => Promise<ChallengeEvent>;
const handler = (event: ChallengeEvent): Promise<ChallengeEvent> =>
    invoke(event, {}, () => assert.fail("the runtime's callback was called"));

function event(triggerSource: string, request: ChallengeEvent["request"], clientId = "sso-client"): ChallengeEvent {
    return { triggerSource, userName: "alice", callerContext: { clientId }, request, response: {} };
}

test("one challenge, and tokens only for its right answer", async () => {
    const define = async (request: ChallengeEvent["request"]) =>
        (await handler(event("DefineAuthChallenge_Authentication", request))).response;
    const passed = { challengeName: "CUSTOM_CHALLENGE", challengeResult: true };

    assert.deepEqual(await define({ session: [] }), { challengeName: "CUSTOM_CHALLENGE", issueTokens: false, failAuthentication: false });
    assert.deepEqual(await define({ session: [passed] }), { issueTokens: true, failAuthentication: false });
    for (const request of [
        { session: [{ ...passed, challengeResult: false }] },
        { session: [{ ...passed, challengeResult: false }, passed] },
        { session: [{ challengeName: "PASSWORD_VERIFIER", challengeResult: true }] },
        { session: [passed], userNotFound: true },
        { session: [], userNotFound: true },
    ]) {
        assert.deepEqual(await define(request), { issueTokens: false, failAuthentication: true });
    }
});

test("each challenge is a new random value", async () => {
    const create = async () => (await handler(event("CreateAuthChallenge_Authentication", {}))).response as {
        publicChallengeParameters: { nonce: string }; privateChallengeParameters: { nonce: string };
    };
    const first = await create();
    assert.match(first.publicChallengeParameters.nonce, /^[0-9a-f]{64}$/);
    assert.deepEqual(first.publicChallengeParameters, first.privateChallengeParameters);
    assert.notEqual((await create()).publicChallengeParameters.nonce, first.publicChallengeParameters.nonce);
});

test("the answer counts only for its own nonce, user, client and key", async () => {
    const verify = async (answer: string | undefined, clientId?: string, userNotFound = false) =>
        (await handler(event("VerifyAuthChallengeResponse_Authentication", {
            privateChallengeParameters: { nonce: "n1" }, challengeAnswer: answer, userNotFound,
        }, clientId))).response.answerCorrect;
    const right = challengeAnswer(KEY, "n1", "Alice", "sso-client");

    assert.equal(await verify(right), true);
    assert.equal(await verify(right, "portal-client"), false);
    assert.equal(await verify(right, undefined, true), false);
    for (const wrong of [
        undefined, "", right.slice(1),
        challengeAnswer(KEY, "n2", "alice", "sso-client"),
        challengeAnswer(KEY, "n1", "bob", "sso-client"),
        challengeAnswer("other", "n1", "alice", "sso-client"),
    ]) {
        assert.equal(await verify(wrong), false);
    }
});

// The portal computes the same value; idea-cluster-manager's test_oidc_sign_in.py pins this pair too.
test("the answer is the one the portal computes", () => {
    assert.equal(challengeAnswer("key", "nonce", "alice", "client"), "1990dcbaf70d2f7ec111fc9cb5fb8c7426b6d93be2caa1947ba77da989c6e198");
});

test("any other trigger is refused", async () => {
    await assert.rejects(handler(event("PreSignUp_SignUp", {})), /unexpected trigger/);
});
