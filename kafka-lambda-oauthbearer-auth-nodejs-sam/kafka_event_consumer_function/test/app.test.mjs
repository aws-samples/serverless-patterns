import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseRecords, lambdaHandler, setPutItemForTesting } from "../app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const event = JSON.parse(readFileSync(path.join(here, "..", "..", "events", "event.json"), "utf-8"));

test("parseRecords flattens and base64-decodes the batch", () => {
  const messages = parseRecords(event);
  assert.equal(messages.length, 10);
  assert.equal(messages[0].topic, "KafkaOAuthBearerLambdaTopic");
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

test("handler reports only the records that failed", async (t) => {
  process.env.DYNAMODB_TABLE_NAME = "test-table";
  const written = [];
  setPutItemForTesting(async ({ Item }) => {
    if (Item.offset.N === "209") throw new Error("simulated DynamoDB failure");
    written.push(Item);
  });
  t.after(() => { setPutItemForTesting(null); delete process.env.DYNAMODB_TABLE_NAME; });
  const result = await lambdaHandler(event);
  assert.deepEqual(result, {
    batchItemFailures: [{ itemIdentifier: { partition: "KafkaOAuthBearerLambdaTopic-1", offset: 209 } }],
  });
  assert.equal(written.length, 9);
});

test("payload fields do not overwrite the key or metadata attributes", async (t) => {
  process.env.DYNAMODB_TABLE_NAME = "test-table";
  const written = [];
  setPutItemForTesting(async ({ Item }) => { written.push(Item); });
  t.after(() => { setPutItemForTesting(null); delete process.env.DYNAMODB_TABLE_NAME; });
  const [first] = Object.values(event.records)[0];
  const payload = JSON.stringify({ offset: "abc", topic: "x", topicPartition: "y", partition: "z", firstName: "Ana" });
  const record = { ...first, value: Buffer.from(payload).toString("base64") };
  const result = await lambdaHandler({ records: { "KafkaOAuthBearerLambdaTopic-1": [record] } });
  assert.deepEqual(result, { batchItemFailures: [] });
  const item = written[0];
  assert.deepEqual(item.offset, { N: "208" });
  assert.deepEqual(item.topic, { S: "KafkaOAuthBearerLambdaTopic" });
  assert.deepEqual(item.partition, { N: "1" });
  assert.deepEqual(item.topicPartition, { S: "KafkaOAuthBearerLambdaTopic-1" });
  assert.deepEqual(item.firstName, { S: "Ana" });
});
