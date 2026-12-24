// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

exports.handler = async (events) => {
  for (const { Item } of events) {
    console.log(JSON.stringify({ orderId: Item.Id.S, orderStatus: Item.Status?.S }));
  }
};
