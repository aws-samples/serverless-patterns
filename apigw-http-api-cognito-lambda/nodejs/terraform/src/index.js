// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

exports.protectedHandler = async () => ({
  statusCode: 200,
  body: "Hello Protected Space!",
});

exports.unprotectedHandler = async () => ({
  statusCode: 200,
  body: "Hello Unprotected Space!",
});
