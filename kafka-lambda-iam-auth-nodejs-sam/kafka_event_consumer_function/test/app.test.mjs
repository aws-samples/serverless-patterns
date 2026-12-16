import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseRecords, lambdaHandler, deps } from "../app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const event = JSON.parse(readFileSync(path.join(here, "..", "..", "events", "event.json"), "utf-8"));

test("parseRecords flattens and base64-decodes the batch", () => {
  const messages = parseRecords(event);
  assert.equal(messages.length, 10);
  assert.equal(messages[0].topic, "KafkaIamLambdaTopic");
  assert.equal(messages[0].partition, 1);
  assert.equal(messages[0].offset, 208);
  assert.equal(messages[0].timestamp, 1790996330920);
  assert.equal(messages[0].timestampType, "CREATE_TIME");
  assert.equal(messages[0].decodedKey, "jthomas@example.org");
  const person = JSON.parse(messages[0].decodedValue);
  assert.equal(person.firstName, "George");
  assert.equal(person.lastName, "Yang");
  assert.equal(person.email, "jthomas@example.org");
  assert.equal(messages[1].offset, 209);
  assert.equal(messages[1].decodedKey, "robert96@example.org");
});

test("handler reports no failures and skips DynamoDB when no table is set", async () => {
  delete process.env.DYNAMODB_TABLE_NAME;
  assert.deepEqual(await lambdaHandler(event), { batchItemFailures: [] });
});

// Swap the table write for a fake one for the duration of a test.
async function withFakeTable(failOffsets, fn) {
  const items = [];
  const realPutItem = deps.putItem;
  process.env.DYNAMODB_TABLE_NAME = "test-table";
  deps.putItem = async ({ Item }) => {
    if (failOffsets.includes(Number(Item.offset.N))) throw new Error("simulated DynamoDB failure");
    items.push(Item);
  };
  try {
    await fn(items);
  } finally {
    deps.putItem = realPutItem;
    delete process.env.DYNAMODB_TABLE_NAME;
  }
}

test("handler reports only the records that failed", async () => {
  await withFakeTable([209], async (items) => {
    assert.deepEqual(await lambdaHandler(event), {
      batchItemFailures: [{ itemIdentifier: { partition: "KafkaIamLambdaTopic-1", offset: 209 } }],
    });
    assert.equal(items.length, 9);
  });
});

test("payload fields do not overwrite the key or metadata attributes", async () => {
  await withFakeTable([], async (items) => {
    const payload = JSON.stringify({ offset: "abc", topic: "x", topicPartition: "y", partition: "z", firstName: "Ana" });
    const record = { ...Object.values(event.records)[0][0], value: Buffer.from(payload).toString("base64") };
    const result = await lambdaHandler({ records: { "KafkaIamLambdaTopic-1": [record] } });
    assert.deepEqual(result, { batchItemFailures: [] });
    const item = items[0];
    assert.deepEqual(item.offset, { N: "208" });
    assert.deepEqual(item.topic, { S: "KafkaIamLambdaTopic" });
    assert.deepEqual(item.partition, { N: "1" });
    assert.deepEqual(item.topicPartition, { S: "KafkaIamLambdaTopic-1" });
    assert.deepEqual(item.firstName, { S: "Ana" });
  });
});
