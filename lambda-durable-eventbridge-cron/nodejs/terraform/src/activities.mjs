// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

export const processBatch = async ({ scheduledAt, amounts }) => ({
  scheduledAt,
  count: amounts.length,
  total: amounts.reduce((sum, amount) => sum + amount, 0),
});

export const notify = async (summary) => {
  console.log("Batch complete", summary);
  return summary;
};
