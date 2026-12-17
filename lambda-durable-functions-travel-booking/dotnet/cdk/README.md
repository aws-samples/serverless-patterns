# AWS Lambda durable functions - Flight booking with payment callback and saga compensation

This sample demonstrates a flight booking workflow using **AWS Lambda durable functions** for .NET. The workflow checks availability, suspends while waiting for the payment gateway to confirm (callback), books with the airline, and handles failures with saga compensation. It spans minutes with zero idle compute cost.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/lambda-durable-functions-travel-booking-cdk-dotnet

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Architecture

```
Start a booking
  Client ── POST /bookings ──▶ Amazon API Gateway ──▶ Booking Starter function
                                                          │ async Invoke (DurableExecutionName = BookingId)
                                                          ▼
                                              Booking durable function ──▶ Amazon DynamoDB
                                              1. Check availability        (callback ID, result)
                                              2. Create callback ── ⏸ SUSPEND
                                                          ▲
Confirm payment                                           │ SendDurableExecutionCallbackSuccess / Failure
  Payment gateway (simulated) ── POST /bookings/payment-confirmation ──▶ Amazon API Gateway
                                                          └──▶ Payment Callback function

After the callback resumes the workflow:
  3. Authorize payment  4. Book flight (on failure: reverse payment)  5. ⏸ Wait (timer)
  6. Capture payment (on failure: cancel flight, reverse payment)  7. Send email  8. Save result
```

## What It Demonstrates

- **Starter function pattern** — A thin proxy Lambda function receives the HTTP request, validates the payload, invokes the durable function asynchronously (`InvocationType.Event`), and returns 202 immediately. This keeps Amazon API Gateway response times under 1 second regardless of workflow duration. The `BookingId` is used as the durable execution name, so a retried request does not start a second booking.
- **Callback (external system interaction)** — Workflow suspends at zero cost, waiting for the payment gateway to call back. Resumes instantly when the confirmation arrives. The callback token is passed in the request body (not URL path) because the token is a binary blob that contains URL-unsafe characters.
- **Success or failure resumption** — A confirmed payment resumes the workflow with a result (`SendDurableExecutionCallbackSuccess`); a declined payment resumes it through the failure path (`SendDurableExecutionCallbackFailure`), which surfaces as an exception the workflow catches and ends cleanly with no funds held.
- **Durable timer** — 2-minute wait for airline confirmation that survives Lambda restarts.
- **Saga compensation** — If the airline rejects the booking (or the booking step fails after retries), the payment is reversed. If payment capture fails after the flight is booked, the flight is cancelled and the payment is reversed. Compensation steps are independently checkpointed and retried.
- **Idempotency** — Payment and booking calls carry an idempotency key derived from the `BookingId`, because steps can run more than once.
- **Fail-fast validation** — Checks availability before initiating payment. No charge attempt if flights are full.
- **Payment lifecycle** — Authorize (hold) → Capture on success, or Reverse on failure.

## Project Structure

```
├── cdk.json
├── example-pattern.json
├── src/
│   ├── CdkDotnetDurablefunctionTravelbooking.slnx
│   ├── .globalconfig
│   ├── Infra/
│   │   ├── Program.cs
│   │   ├── InfraStack.cs
│   │   ├── GlobalSuppressions.cs
│   │   └── Infra.csproj
│   └── TravelBooking/
│       ├── Function.cs                # Durable workflow (FlightBookingHandler)
│       ├── BookingStarterHandler.cs   # Thin Lambda — validates request, invokes workflow async, returns 202
│       ├── PaymentCallbackHandler.cs  # Thin Lambda function — resumes workflow on payment confirmation
│       ├── BookingServices.cs         # Mock services (availability, payment, airline, notifications)
│       ├── Models.cs                  # Input/output record types
│       └── TravelBooking.csproj
└── README.md
```

---

## Prerequisites

- [An AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) with permissions to deploy the stack (AWS CloudFormation, AWS Lambda, Amazon API Gateway, Amazon DynamoDB, Amazon SQS, Amazon CloudWatch Logs and AWS IAM)
- [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html), installed and configured (`aws configure`)
- [Git](https://git-scm.com/downloads)
- [Node.js](https://nodejs.org/) (required by the AWS CDK CLI)
- [AWS CDK CLI](https://docs.aws.amazon.com/cdk/v2/guide/getting-started.html) (`npm install -g aws-cdk`), with your account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) (`cdk bootstrap`)
- [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0)
- [jq](https://jqlang.github.io/jq/download/) and [curl](https://curl.se/download.html) for the test steps
- An AWS Region where Lambda durable functions are available. See [AWS Capabilities by Region](https://builder.aws.com/build/capabilities).
- The sample uses the generally available `Amazon.Lambda.DurableExecution` NuGet package. Check the [NuGet page](https://www.nuget.org/packages/Amazon.Lambda.DurableExecution) for newer versions.

---

## Deploy

1. Clone the repository and change to the pattern directory. Run all commands from this directory, because `cdk.json` uses paths relative to it:

    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/lambda-durable-functions-travel-booking/dotnet/cdk
    ```

1. Deploy the stack. `cdk deploy` runs `dotnet publish` for you during synthesis, so a separate `dotnet build` is optional:

    ```bash
    cdk deploy
    ```

The stack creates:

| Resource | Description |
|----------|-------------|
| Amazon DynamoDB table | Stores callback tokens (for testing) and booking results |
| Booking Lambda function | Durable workflow (512 MB, 30-minute execution timeout) |
| Booking Starter Lambda function | Thin proxy — validates request, invokes workflow async, returns 202 |
| Payment Callback Lambda function | Thin proxy — resumes the durable function on payment confirmation |
| Amazon SQS queue | Dead-letter queue for failed asynchronous invocations of the booking function |
| Amazon API Gateway REST API | Two routes: `POST /bookings` and `POST /bookings/payment-confirmation` |
| Amazon CloudWatch log groups | One per function, with one-week retention |

Stack outputs: `ApiUrl`, `BookingsEndpoint`, `PaymentCallbackEndpoint`, `BookingsTableName` and `BookingFunctionArn`.

---

## How it works

The Booking Starter function validates the request and starts the durable function with the `BookingId` as the execution name. The durable function stores a callback ID in Amazon DynamoDB and suspends. The simulated payment gateway (you, with `curl`) calls `POST /bookings/payment-confirmation`, and the Payment Callback function sends the result to the suspended workflow. The workflow then authorizes payment, books the flight, waits on a durable timer, captures payment and stores the result.

Notes:

- Both API routes are unauthenticated to keep the sample easy to test. A real payment webhook must authenticate the caller, and the callback ID should be treated as a secret. See the comments in `src/Infra/InfraStack.cs`.
- The execution input includes the email and card holder name, and Lambda keeps it for the 7-day retention period. In production code, pass a tokenized payment reference instead of card data.

---

## Testing

### Capture stack outputs

```bash
STACK_NAME="CdkDotnetDurablefunctionTravelbookingStack"

API_URL=$(aws cloudformation describe-stacks --stack-name $STACK_NAME \
    --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)

TABLE_NAME=$(aws cloudformation describe-stacks --stack-name $STACK_NAME \
    --query "Stacks[0].Outputs[?OutputKey=='BookingsTableName'].OutputValue" --output text)
```

### Define helper functions

These functions keep every test case copy-pasteable. Each takes a booking ID.

```bash
# start_booking <BookingId> <Origin>   (Origin "FULL" or "FAIL" triggers the failure tests below)
start_booking() {
  curl -s -X POST "${API_URL}bookings" \
    -H "Content-Type: application/json" \
    -d "{
      \"BookingId\": \"$1\",
      \"Email\": \"traveler@example.com\",
      \"Flight\": {
        \"Origin\": \"$2\",
        \"Destination\": \"JFK\",
        \"DepartureDate\": \"2026-08-15T00:00:00Z\",
        \"ReturnDate\": \"2026-08-22T00:00:00Z\",
        \"CabinClass\": \"Economy\"
      },
      \"Payment\": { \"CardLast4\": \"4242\", \"CardHolder\": \"Jane Doe\" }
    }" | jq .
}

# get_callback_id <BookingId>   (waits until the workflow has stored the callback ID)
get_callback_id() {
  local id=""
  for _ in $(seq 1 30); do
    id=$(aws dynamodb get-item --table-name "$TABLE_NAME" \
      --key "{\"BookingId\":{\"S\":\"$1\"},\"SK\":{\"S\":\"CALLBACK#otp\"}}" \
      --query "Item.CallbackId.S" --output text)
    if [ -n "$id" ] && [ "$id" != "None" ]; then echo "$id"; return 0; fi
    sleep 2
  done
  echo "Callback ID not found" >&2; return 1
}

# send_payment_status <CallbackId> <Confirmed|Declined>
send_payment_status() {
  curl -s -X POST "${API_URL}bookings/payment-confirmation" \
    -H "Content-Type: application/json" \
    -d "{
      \"CallbackId\": \"$1\",
      \"Status\": \"$2\",
      \"TransactionRef\": \"TXN-$2\"
    }" | jq .
}

# get_result <BookingId>
get_result() {
  aws dynamodb get-item --table-name "$TABLE_NAME" \
    --key "{\"BookingId\":{\"S\":\"$1\"},\"SK\":{\"S\":\"RESULT\"}}" | jq .
}
```

### Test: Successful booking

1. Start the booking. The API returns 202 right away. Within a few seconds the workflow stores the callback ID and suspends. While suspended, no compute charges accrue.

    ```bash
    start_booking BK-001 SEA
    ```

1. Get the callback ID:

    ```bash
    CALLBACK_ID=$(get_callback_id BK-001)
    echo $CALLBACK_ID
    ```

1. Simulate the payment gateway confirming. This resumes the durable function, which continues through authorization → booking → airline wait → capture → email → save.

    ```bash
    send_payment_status "$CALLBACK_ID" Confirmed
    ```

1. Wait approximately 2-3 minutes for the durable timer (airline confirmation wait) and the remaining steps to complete, then check the result. Expect `"Status": "Confirmed"`:

    ```bash
    get_result BK-001
    ```

### Test: Repeated BookingId

Send the same request again while `BK-001` exists:

```bash
start_booking BK-001 SEA
```

The BookingId is the durable execution name. An identical request returns the existing execution instead of starting a second booking. A request with the same `BookingId` and different details is rejected. The starter maps the conflict to a 409 response; if you see a 202 instead, Lambda reported the conflict asynchronously and the second execution was not started.

### Test: No availability (fails fast)

Use `FULL` as origin. The workflow completes immediately with an "Unavailable" result. No payment is initiated and no callback is created:

```bash
start_booking BK-002 FULL
sleep 5
get_result BK-002
```

The response is still 202 (the starter always invokes async), but the durable function finishes in under a second. No callback was stored:

```bash
aws dynamodb get-item --table-name $TABLE_NAME \
    --key '{"BookingId":{"S":"BK-002"},"SK":{"S":"CALLBACK#otp"}}' | jq .
```

### Test: Booking failure (saga compensation)

Use `FAIL` as origin. It passes the availability check, but the airline rejects the booking after payment authorization, which triggers saga compensation:

```bash
start_booking BK-003 FAIL
CALLBACK_ID=$(get_callback_id BK-003)
send_payment_status "$CALLBACK_ID" Confirmed
sleep 10
get_result BK-003
```

You should see `"Status": "Failed"`, `"FailureReason": "Airline rejected the booking."`, and the actions list showing the payment reversal.

### Test: Declined payment (failure callback)

Send a **Declined** status. The Payment Callback function calls `SendDurableExecutionCallbackFailure`, which surfaces inside the workflow as a `CallbackFailedException`. Any `Status` other than `Confirmed` or `Declined` is rejected with a 400 response.

```bash
start_booking BK-004 SEA
CALLBACK_ID=$(get_callback_id BK-004)
send_payment_status "$CALLBACK_ID" Declined
sleep 10
get_result BK-004
```

The workflow ends cleanly with `"Status": "Failed"`. No payment authorization is attempted, so no funds are held.

Sending a second status for the same callback returns a 4xx response (for example 410 if the callback already completed) instead of a server error:

```bash
send_payment_status "$CALLBACK_ID" Confirmed
```

### Test: No response (callback timeout)

Start a booking but **do not** send a payment confirmation. The callback has a 10-minute timeout (`CallbackConfig.Timeout`). When it elapses, Lambda resumes the workflow through the failure path and the booking ends as `Failed`:

```bash
start_booking BK-005 SEA
# Wait about 10 minutes, then:
get_result BK-005
```

You should see `"Status": "Failed"` with `"FailureReason": "Payment confirmation timed out after 10 minutes. No funds were held."`. The workflow tells this case apart from a decline by the exception type (`CallbackTimeoutException`).

---

## Cleanup

1. Delete the stack. The log groups are part of the stack, so they are deleted with it:

    ```bash
    cdk destroy
    ```

1. Confirm the stack is deleted. The command lists `DELETE_COMPLETE` when deletion has finished:

    ```bash
    aws cloudformation list-stacks \
        --stack-status-filter DELETE_COMPLETE DELETE_IN_PROGRESS DELETE_FAILED \
        --query "StackSummaries[?StackName=='CdkDotnetDurablefunctionTravelbookingStack'].StackStatus"
    ```

    A `DELETE_FAILED` entry means that resources remain. Check the stack events in the CloudFormation console.

---

## References

- [Amazon.Lambda.DurableExecution SDK](https://github.com/aws/aws-lambda-dotnet/tree/master/Libraries/src/Amazon.Lambda.DurableExecution)
- [AWS Durable Execution SDK: Callback](https://docs.aws.amazon.com/durable-execution/sdk-reference/operations/callback/)
- [AWS Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)
- [AWS CDK .NET Reference](https://docs.aws.amazon.com/cdk/api/v2/dotnet/)

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
