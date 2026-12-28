/**
 * The analytics sink turns one Kinesis batch into one OpenSearch `_bulk` request.
 *
 * The three actions render different lines, the batch is ordered by the record timestamp rather
 * than by delivery order, and a failed request is logged and swallowed: throwing would make the
 * stream event source retry the batch and block the shard behind it.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type {
    AnalyticsSinkEvent,
    AnalyticsSinkLogger,
    BulkResponse,
} from "../../src/lambda/idea_analytics_sink/index.ts";
import { bulkUrl, createHandler, signOpenSearchPost } from "../../src/lambda/idea_analytics_sink/index.ts";

const ENDPOINT = "vpc-idea-analytics.us-east-2.es.amazonaws.com";
const TEST_ENV: NodeJS.ProcessEnv = {
    AWS_ACCESS_KEY_ID: "access-key-one",
    AWS_SECRET_ACCESS_KEY: ["test", "one"].join("-"),
    AWS_SESSION_TOKEN: "test-token-one",
    AWS_REGION: "us-east-2",
};
const FIXED_NOW = new Date("2026-12-28T12:00:00.000Z");

interface SinkEntry {
    document_id: string;
    index_id: string;
    action: string;
    entry?: unknown;
    timestamp: number | string;
}

/** One Kinesis record carrying a base64 payload, the way the stream delivers it. */
function record(entry: SinkEntry): AnalyticsSinkEvent["Records"][number] {
    return { kinesis: { data: Buffer.from(JSON.stringify(entry), "utf8").toString("base64") } };
}

function makeLogger(): { logger: AnalyticsSinkLogger; infos: string[]; errors: string[] } {
    const infos: string[] = [];
    const errors: string[] = [];
    return {
        infos,
        errors,
        logger: {
            info: (message: string): void => {
                infos.push(message);
            },
            error: (message: string): void => {
                errors.push(message);
            },
        },
    };
}

/** Run the handler over one batch and return what the request function was handed. */
async function run(
    entries: SinkEntry[],
    response: BulkResponse | Error = { status: 200, body: '{"took":3,"errors":false,"items":[]}' },
    env: NodeJS.ProcessEnv = TEST_ENV,
): Promise<{
    calls: Array<{ url: string; body: string; headers: Record<string, string> }>;
    infos: string[];
    errors: string[];
}> {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const logs = makeLogger();
    await createHandler({
        endpoint: ENDPOINT,
        logger: logs.logger,
        env: () => env,
        now: () => FIXED_NOW,
        request: async (input): Promise<BulkResponse> => {
            calls.push(input);
            if (response instanceof Error) throw response;
            return response;
        },
    })({ Records: entries.map(record) });
    return { calls, infos: logs.infos, errors: logs.errors };
}

test("the three actions render their exact bulk lines", async () => {
    const { calls } = await run([
        {
            document_id: "job-1",
            index_id: "idea-jobs",
            action: "CREATE_ENTRY",
            entry: { job_id: "job-1", state: "queued" },
            timestamp: 1,
        },
        {
            document_id: "job-2",
            index_id: "idea-jobs",
            action: "UPDATE_ENTRY",
            entry: { state: "running" },
            timestamp: 2,
        },
        {
            document_id: "job-3",
            index_id: "idea-jobs",
            action: "DELETE_ENTRY",
            timestamp: 3,
        },
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, `https://${ENDPOINT}/_bulk`);
    assert.deepEqual(calls[0]?.body.split("\n"), [
        '{"create":{"_index":"idea-jobs","_id":"job-1"}}',
        '{"job_id":"job-1","state":"queued"}',
        '{"update":{"_index":"idea-jobs","_id":"job-2"}}',
        '{"doc":{"state":"running"},"doc_as_upsert":true}',
        '{"delete":{"_index":"idea-jobs","_id":"job-3"}}',
        "",
    ]);
});

test("the batch is ordered by the record timestamp, not by delivery order", async () => {
    const { calls } = await run([
        { document_id: "c", index_id: "i", action: "DELETE_ENTRY", timestamp: 30 },
        { document_id: "a", index_id: "i", action: "DELETE_ENTRY", timestamp: 10 },
        { document_id: "b", index_id: "i", action: "DELETE_ENTRY", timestamp: 20 },
    ]);

    assert.deepEqual(
        (calls[0]?.body ?? "").trim().split("\n"),
        [
            '{"delete":{"_index":"i","_id":"a"}}',
            '{"delete":{"_index":"i","_id":"b"}}',
            '{"delete":{"_index":"i","_id":"c"}}',
        ],
    );
});

test("records sharing a timestamp keep the order the stream delivered them in", async () => {
    const { calls } = await run([
        { document_id: "first", index_id: "i", action: "DELETE_ENTRY", timestamp: 7 },
        { document_id: "second", index_id: "i", action: "DELETE_ENTRY", timestamp: 7 },
    ]);

    assert.deepEqual(
        (calls[0]?.body ?? "").trim().split("\n"),
        ['{"delete":{"_index":"i","_id":"first"}}', '{"delete":{"_index":"i","_id":"second"}}'],
    );
});

test("the response summary is logged", async () => {
    const { infos, errors } = await run(
        [{ document_id: "a", index_id: "i", action: "DELETE_ENTRY", timestamp: 1 }],
        { status: 200, body: '{"took":3,"errors":true,"items":[{"delete":{"status":404}}]}' },
    );

    assert.deepEqual(errors, []);
    assert.equal(infos.length, 1);
    assert.match(infos[0] ?? "", /status 200/);
    assert.match(infos[0] ?? "", /items 1/);
    assert.match(infos[0] ?? "", /errors true/);
});

test("a failed request is logged and swallowed so the shard is not blocked", async () => {
    const { infos, errors } = await run(
        [{ document_id: "a", index_id: "i", action: "DELETE_ENTRY", timestamp: 1 }],
        new Error("synthetic bulk failure"),
    );

    assert.deepEqual(infos, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /synthetic bulk failure/);
});

test("an undecodable record is logged and swallowed, and nothing is posted", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const logs = makeLogger();

    await createHandler({
        endpoint: ENDPOINT,
        logger: logs.logger,
        request: async (input): Promise<BulkResponse> => {
            calls.push(input);
            return { status: 200, body: "{}" };
        },
    })({ Records: [{ kinesis: { data: Buffer.from("not json", "utf8").toString("base64") } }] });

    assert.deepEqual(calls, []);
    assert.equal(logs.errors.length, 1);
});

test("an empty batch posts nothing", async () => {
    const { calls, errors } = await run([]);
    assert.deepEqual(calls, []);
    assert.deepEqual(errors, []);
});

test("an endpoint that already carries a scheme is not given a second one", () => {
    assert.equal(bulkUrl(ENDPOINT), `https://${ENDPOINT}/_bulk`);
    assert.equal(bulkUrl(`https://${ENDPOINT}`), `https://${ENDPOINT}/_bulk`);
});


test("an update recreates a missing software stack document", async () => {
    const stack = {
        stack_id: "ss-base-rocky9-x86-64-base", name: "Rocky Linux 9",
        base_os: "rocky9", architecture: "x86_64", ami_id: "ami-example",
        enabled: true, projects: [{ project_id: "research", name: "research" }],
    };
    const { calls } = await run([{
        document_id: stack.stack_id, index_id: "idea-software-stacks",
        action: "UPDATE_ENTRY", entry: stack, timestamp: 1,
    }]);
    const firstCall = calls[0];
    assert.ok(firstCall !== undefined);
    const lines = firstCall.body.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines, [
        { update: { _index: "idea-software-stacks", _id: stack.stack_id } },
        { doc: stack, doc_as_upsert: true },
    ]);
});

test("bulk requests carry valid SigV4 headers for the es service", async () => {
    const { calls, errors } = await run([
        { document_id: "job-1", index_id: "idea-jobs", action: "DELETE_ENTRY", timestamp: 1 },
    ]);
    assert.deepEqual(errors, []);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.headers["host"], ENDPOINT);
    assert.equal(call.headers["x-amz-date"], "20261228T120000Z");
    assert.equal(call.headers["x-amz-security-token"], "test-token-one");
    assert.match(
        call.headers["authorization"] ?? "",
        /^AWS4-HMAC-SHA256 Credential=access-key-one\/20261228\/us-east-2\/es\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    // Verified byte-for-byte against botocore.auth.SigV4Auth for the same inputs.
    const vector = signOpenSearchPost({
        url: `https://${ENDPOINT}/_bulk`,
        body: Buffer.from('{"delete":{"_index":"i","_id":"a"}}\n', "utf8"),
        credentials: {
            accessKeyId: "access-key-one",
            secretAccessKey: "test-secret-one",
            sessionToken: "test-token-one",
            region: "us-east-2",
        },
        now: FIXED_NOW,
    });
    assert.equal(
        vector["authorization"],
        "AWS4-HMAC-SHA256 Credential=access-key-one/20261228/us-east-2/es/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=5063baa7837b7d860c4604d393b32161487a30ed09da2df5fbda536ba51f6393",
    );
});

test("rotated Lambda credentials take effect on the next invocation without restart", async () => {
    let currentEnv: NodeJS.ProcessEnv = { ...TEST_ENV };
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const logs = makeLogger();
    const invoke = createHandler({
        endpoint: ENDPOINT,
        logger: logs.logger,
        env: () => currentEnv,
        now: () => FIXED_NOW,
        request: async (input): Promise<BulkResponse> => {
            calls.push(input);
            return { status: 200, body: '{"errors":false,"items":[]}' };
        },
    });
    const batch = { Records: [record({ document_id: "a", index_id: "i", action: "DELETE_ENTRY", timestamp: 1 })] };
    await invoke(batch);

    currentEnv = {
        AWS_ACCESS_KEY_ID: "access-key-two",
        AWS_SECRET_ACCESS_KEY: ["test", "two"].join("-"),
        AWS_SESSION_TOKEN: "test-token-two",
        AWS_REGION: "us-east-2",
    };
    await invoke(batch);

    assert.deepEqual(logs.errors, []);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.headers["x-amz-security-token"], "test-token-one");
    assert.match(calls[0]?.headers["authorization"] ?? "", /Credential=access-key-one\//);
    assert.equal(calls[1]?.headers["x-amz-security-token"], "test-token-two");
    assert.match(calls[1]?.headers["authorization"] ?? "", /Credential=access-key-two\//);
    assert.notEqual(calls[0]?.headers["authorization"], calls[1]?.headers["authorization"]);
});

test("missing signing credentials are logged and swallowed without posting", async () => {
    const { calls, errors } = await run(
        [{ document_id: "a", index_id: "i", action: "DELETE_ENTRY", timestamp: 1 }],
        { status: 200, body: "{}" },
        { AWS_REGION: "us-east-2" },
    );
    assert.deepEqual(calls, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /AWS credentials are missing/);
});
