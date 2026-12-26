// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalDurableTestRunner } from "@aws/durable-execution-sdk-js-testing";
import { handler } from "../src/workflow.mjs";
import { processBatch, notify } from "../src/activities.mjs";

test("the workflow resumes after the wait without processing the batch twice", async (t) => {
  await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
  t.after(() => LocalDurableTestRunner.teardownTestEnvironment());

  process.env.PROCESSOR_ARN = "process-batch";
  process.env.NOTIFIER_ARN = "notify";
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  const processOnce = t.mock.fn(processBatch);
  const notifyOnce = t.mock.fn(notify);
  runner.registerFunction(process.env.PROCESSOR_ARN, processOnce);
  runner.registerFunction(process.env.NOTIFIER_ARN, notifyOnce);

  const scheduledAt = "2026-01-01T00:00:00Z";
  const result = await runner.run({ payload: { scheduledAt, amounts: [12, 8, 5] } });

  assert.equal(result.getStatus(), "SUCCEEDED");
  assert.deepEqual(result.getOperations().map((op) => op.getName()), ["process", "pause", "notify"]);
  assert.equal(runner.getOperation("pause").getWaitDetails().waitSeconds, 10);
  assert.ok(result.getInvocations().length > 1);
  assert.equal(processOnce.mock.callCount(), 1);
  assert.equal(notifyOnce.mock.callCount(), 1);
  assert.deepEqual(result.getResult(), { scheduledAt, count: 3, total: 25 });
});
