import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseRecords, lambdaHandler, setPutItem } from "../app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const event = JSON.parse(readFileSync(path.join(here, "..", "..", "events", "event.json"), "utf-8"));

test("parseRecords flattens and base64-decodes the batch", () => {
  const messages = parseRecords(event);
  assert.equal(messages.length, 10);
  assert.equal(messages[0].topic, "KafkaIamOAuthBearerLambdaTopic");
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

// Records every item written, and fails the write for the offsets in failOffsets.
function fakeTable(failOffsets = []) {
  const items = [];
  const put = async ({ Item }) => {
    if (failOffsets.includes(Number(Item.offset.N))) throw new Error("simulated DynamoDB failure");
    items.push(Item);
  };
  return { items, put };
}

test("handler reports only the records that failed", async (t) => {
  process.env.DYNAMODB_TABLE_NAME = "test-table";
  const table = fakeTable([209]);
  setPutItem(table.put);
  t.after(() => { setPutItem(); delete process.env.DYNAMODB_TABLE_NAME; });
  assert.deepEqual(await lambdaHandler(event), {
    batchItemFailures: [
      { itemIdentifier: { partition: "KafkaIamOAuthBearerLambdaTopic-1", offset: 209 } },
    ],
  });
  assert.equal(table.items.length, 9);
});

test("payload fields don't overwrite the key or metadata attributes", async (t) => {
  process.env.DYNAMODB_TABLE_NAME = "test-table";
  const table = fakeTable();
  setPutItem(table.put);
  t.after(() => { setPutItem(); delete process.env.DYNAMODB_TABLE_NAME; });
  const payload = JSON.stringify({
    offset: "abc", topic: "x", partition: "z", topicPartition: "y", firstName: "Ana",
  });
  const [partitionKey, records] = Object.entries(event.records)[0];
  const record = { ...records[0], value: Buffer.from(payload).toString("base64") };
  const result = await lambdaHandler({ ...event, records: { [partitionKey]: [record] } });
  assert.deepEqual(result, { batchItemFailures: [] });
  const item = table.items[0];
  assert.deepEqual(item.offset, { N: "208" });
  assert.deepEqual(item.topic, { S: "KafkaIamOAuthBearerLambdaTopic" });
  assert.deepEqual(item.partition, { N: "1" });
  assert.deepEqual(item.topicPartition, { S: "KafkaIamOAuthBearerLambdaTopic-1" });
  assert.deepEqual(item.firstName, { S: "Ana" });
});
