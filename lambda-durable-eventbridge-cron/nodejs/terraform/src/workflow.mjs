// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { withDurableExecution } from "@aws/durable-execution-sdk-js";

export const handler = withDurableExecution(async (event, context) => {
  const summary = await context.invoke("process", process.env.PROCESSOR_ARN, event);
  await context.wait("pause", { seconds: 10 });
  return context.invoke("notify", process.env.NOTIFIER_ARN, summary);
});
