// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Scaffolding behind GET /orders. The HTTP API JWT authorizer has already verified the token
// and checked the orders/read scope, so the handler only echoes the verified claims.
export const handler = async (event) => {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      caller: { clientId: claims.client_id, scope: claims.scope },
      orders: [
        { orderId: '1001', status: 'SHIPPED' },
        { orderId: '1002', status: 'PROCESSING' },
      ],
    }),
  };
};
