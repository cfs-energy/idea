import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cognito's three custom authentication triggers, for a sign-in the portal has already checked
 * with the identity provider. The challenge is a random value; the answer is an HMAC over that
 * value, the username and the app client, made with a key only the portal and this function can
 * read. The portal makes one only for its single sign-on client, so it is no use with another.
 */
export interface ChallengeEvent {
    triggerSource?: string;
    userName?: string;
    callerContext?: { clientId?: string };
    request: {
        userNotFound?: boolean;
        session?: Array<{ challengeName?: string; challengeResult?: boolean }>;
        privateChallengeParameters?: Record<string, string>;
        challengeAnswer?: string;
    };
    response: Record<string, unknown>;
}

export function challengeAnswer(
    key: string,
    nonce: string,
    username: string,
    clientId: string,
): string {
    return createHmac("sha256", key)
        .update(`${nonce}\n${username.toLowerCase()}\n${clientId}`)
        .digest("hex");
}

/** Read the key from Secrets Manager. The error names no value. */
async function readKey(): Promise<string> {
    const { GetSecretValueCommand, SecretsManagerClient } = await import(
        "@aws-sdk/client-secrets-manager"
    );
    const result = await new SecretsManagerClient({}).send(
        new GetSecretValueCommand({ SecretId: process.env.CHALLENGE_SECRET_ARN }),
    );
    if (!result.SecretString) {
        throw new Error("the sign-in challenge key is empty");
    }
    return result.SecretString;
}

function sameText(expected: string, answer: string): boolean {
    const left = Buffer.from(expected);
    const right = Buffer.from(answer);
    return left.length === right.length && timingSafeEqual(left, right);
}

/** The runtime calls the handler with a callback as its third argument, so the key reader is injected here. */
export function createHandler(key: () => Promise<string> = readKey): (event: ChallengeEvent) => Promise<ChallengeEvent> {
    return async (event) => {
        const { request } = event;
        switch (event.triggerSource) {
            case "DefineAuthChallenge_Authentication": {
                const session = request.session ?? [];
                const first = session.length === 0 && request.userNotFound !== true;
                // one challenge, one answer: a wrong one ends the sign-in
                const passed =
                    request.userNotFound !== true &&
                    session.length === 1 &&
                    session[0]?.challengeName === "CUSTOM_CHALLENGE" &&
                    session[0].challengeResult === true;
                event.response = first
                    ? { challengeName: "CUSTOM_CHALLENGE", issueTokens: false, failAuthentication: false }
                    : { issueTokens: passed, failAuthentication: !passed };
                return event;
            }
            case "CreateAuthChallenge_Authentication": {
                const nonce = randomBytes(32).toString("hex");
                event.response = {
                    publicChallengeParameters: { nonce },
                    privateChallengeParameters: { nonce },
                };
                return event;
            }
            case "VerifyAuthChallengeResponse_Authentication": {
                const nonce = request.privateChallengeParameters?.nonce;
                const clientId = event.callerContext?.clientId;
                const complete = Boolean(
                    nonce && clientId && event.userName && request.challengeAnswer && request.userNotFound !== true,
                );
                event.response = {
                    answerCorrect:
                        complete &&
                        sameText(
                            challengeAnswer(await key(), nonce!, event.userName!, clientId!),
                            request.challengeAnswer!,
                        ),
                };
                return event;
            }
            default:
                throw new Error("unexpected trigger");
        }
    };
}

/** AWS Lambda entry point; stack configuration must use Handler index.handler. */
export const handler = createHandler();
