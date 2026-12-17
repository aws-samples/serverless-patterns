using System.Globalization;
using Amazon.DynamoDBv2;
using Amazon.DynamoDBv2.Model;
using Amazon.Lambda.Core;
using Amazon.Lambda.DurableExecution;
using Amazon.Lambda.Serialization.SystemTextJson;

[assembly: LambdaSerializer(typeof(DefaultLambdaJsonSerializer))]

namespace TravelBooking;

/// <summary>
/// Lambda durable function implementing a flight booking workflow with
/// payment confirmation callback, and saga compensation.
///
/// Workflow:
///   1. Check flight availability and fare
///   2. Wait for payment confirmation (callback — Lambda suspends)
///      Payment gateway handles OTP with user, then calls us back.
///   3. Authorize payment (hold funds after confirmation)
///   4. Book flight with airline
///   4b. SAGA COMPENSATION: if booking fails → reverse payment (checkpointed)
///   5. Wait for airline to confirm reservation (durable timer)
///   6. Capture payment (settle the hold)
///   6b. SAGA COMPENSATION: if capture fails → cancel flight, reverse payment
///   7. Send confirmation email (best effort)
///   8. Persist final result
/// </summary>
internal sealed class FlightBookingHandler
{
    private static readonly IAmazonDynamoDB DynamoDbClient = new AmazonDynamoDBClient();

    // Compensation steps must not give up on a transient error halfway through a saga.
    private static readonly StepConfig CompensationStepConfig = new()
    {
        RetryStrategy = RetryStrategy.Exponential(
            maxAttempts: 10,
            initialDelay: TimeSpan.FromSeconds(2),
            maxDelay: TimeSpan.FromSeconds(60),
            backoffRate: 2.0,
            jitter: JitterStrategy.Full)
    };

    // Steps that only write to DynamoDB.
    private static readonly StepConfig PersistStepConfig = new() { RetryStrategy = RetryStrategy.Transient };

    private static readonly string TableName =
        Environment.GetEnvironmentVariable("BOOKINGS_TABLE_NAME")
        ?? throw new InvalidOperationException("BOOKINGS_TABLE_NAME environment variable is not set.");

    public Task<DurableExecutionInvocationOutput> Handler(
        DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<FlightBookingRequest, FlightBookingResult>(Workflow, input, context);

    private async Task<FlightBookingResult> Workflow(FlightBookingRequest request, IDurableContext ctx)
    {
        var actions = new List<string>();

        // ══════════════════════════════════════════════════════════════════
        // Phase 1: Check availability and current fare
        // Fail fast before taking any payment if no seats exist.
        // ══════════════════════════════════════════════════════════════════
        var availability = await ctx.StepAsync(
            async (_, ct) => await AvailabilityService.CheckFlightAsync(request.Flight, ct),
            name: "check-availability",
            config: PersistStepConfig);

        if (!availability.IsAvailable)
        {
            var unavailableResult = new FlightBookingResult(
                request.BookingId, "Unavailable", null, 0,
                availability.UnavailableReason, actions);

            await ctx.StepAsync(
                async (_, ct) => await SaveResultAsync(request.BookingId, unavailableResult, ct),
                name: "save-unavailable-result",
                config: PersistStepConfig);

            return unavailableResult;
        }

        actions.Add($"Flight available at ${availability.FarePrice}");

        // ══════════════════════════════════════════════════════════════════
        // Phase 2: Initiate payment — send request to payment gateway
        // The callback ID is sent to the payment gateway along with the
        // charge amount. The gateway handles OTP with the user directly.
        // Once verified, the gateway calls POST /bookings/payment-confirmation
        // to resume this workflow. Lambda suspends (zero cost) until then.
        // ══════════════════════════════════════════════════════════════════
        var otpCallback = await ctx.CreateCallbackAsync<PaymentConfirmation>(
            name: "await-payment-confirmation",
            config: new CallbackConfig { Timeout = TimeSpan.FromMinutes(10) });

        // Store the callback ID so testers can retrieve it.
        // In production this would be sent to the payment gateway instead.
        // The callback ID is a bearer token, so it is kept out of the actions list
        // that ends up in the execution output and the RESULT item.
        await ctx.StepAsync(
            async (_, ct) => await SaveCallbackIdAsync(request.BookingId, otpCallback.CallbackId, ct),
            name: "store-payment-callback-id",
            config: PersistStepConfig);

        actions.Add("Payment callback created");

        // The callback resumes here. GetResultAsync throws if the payment gateway
        // reported a failure (declined) or if the 10-minute timeout elapsed.
        // Either way, no funds were held, so we fail the booking cleanly.
        PaymentConfirmation? paymentConfirmation;
        try
        {
            paymentConfirmation = await otpCallback.GetResultAsync();
            actions.Add($"Payment confirmed: {paymentConfirmation.TransactionRef}");
        }
        catch (CallbackException ex)
        {
            var (reason, action) = ex switch
            {
                CallbackTimeoutException =>
                    ("Payment confirmation timed out after 10 minutes. No funds were held.",
                     "Payment confirmation timed out"),
                CallbackFailedException f when string.Equals(f.ErrorType, "PaymentDeclined",
                    StringComparison.OrdinalIgnoreCase) =>
                    ("Payment was declined by the gateway. No funds were held.", "Payment declined"),
                _ =>
                    ("Payment confirmation failed. No funds were held.", "Payment confirmation failed")
            };

            var failedResult = new FlightBookingResult(
                request.BookingId, "Failed", null, 0, reason, [..actions, action]);

            // Persist the terminal result so it can be queried like any other outcome.
            await ctx.StepAsync(
                async (_, ct) => await SaveResultAsync(request.BookingId, failedResult, ct),
                name: "save-unconfirmed-result",
                config: PersistStepConfig);

            return failedResult;
        }

        // ══════════════════════════════════════════════════════════════════
        // Phase 3: Authorize payment (hold funds after OTP confirmed)
        // Steps can run more than once (retries), so the gateway call carries
        // an idempotency key. A repeated call returns the same authorization.
        // ══════════════════════════════════════════════════════════════════
        var paymentAuth = await ctx.StepAsync(
            async (_, ct) => await PaymentService.AuthorizeAsync(
                request.Payment, availability.FarePrice, $"{request.BookingId}-authorize", ct),
            name: "authorize-payment",
            config: new StepConfig { RetryStrategy = RetryStrategy.Default });

        actions.Add($"Payment authorized: {paymentAuth.AuthorizationId}");

        // ══════════════════════════════════════════════════════════════════
        // Phase 4: Book the flight with the airline
        // ══════════════════════════════════════════════════════════════════
        FlightConfirmation flightConfirmation;
        string? bookingFailure = null;
        try
        {
            flightConfirmation = await ctx.StepAsync(
                async (_, ct) => await FlightService.BookAsync(
                    request.Flight, $"{request.BookingId}-book", availability.FarePrice, ct),
                name: "book-flight",
                config: new StepConfig { RetryStrategy = RetryStrategy.Default });

            if (flightConfirmation.Status == "Failed")
                bookingFailure = "Airline rejected the booking.";
        }
        catch (StepException)
        {
            // Retries are exhausted. The failure is checkpointed, so this catch is replay-safe.
            flightConfirmation = new FlightConfirmation("", "Failed", "", 0);
            bookingFailure = "Airline booking failed after retries.";
        }

        // ══════════════════════════════════════════════════════════════════
        // Phase 4b (Saga Compensation): If booking failed, reverse payment.
        // Each compensation is a checkpointed step — if Lambda is
        // interrupted during compensation, it resumes without re-executing.
        // ══════════════════════════════════════════════════════════════════
        if (bookingFailure is not null)
        {
            await ctx.StepAsync(
                async (_, ct) => await PaymentService.ReverseAsync(paymentAuth.AuthorizationId, ct),
                name: "compensate-reverse-payment",
                config: CompensationStepConfig);

            actions.Add($"Saga compensation: reversed payment {paymentAuth.AuthorizationId}");

            return await SaveFailedResultAsync(ctx, request.BookingId, bookingFailure, actions,
                "save-compensated-result");
        }

        actions.Add($"Flight booked: {flightConfirmation.ConfirmationId}");

        // ══════════════════════════════════════════════════════════════════
        // Phase 5: Wait for airline to process the reservation
        // Airlines confirm asynchronously. Lambda suspends (no cost).
        // ══════════════════════════════════════════════════════════════════
        await ctx.WaitAsync(TimeSpan.FromMinutes(2), name: "await-airline-confirmation");
        actions.Add("Airline confirmation received");

        // ══════════════════════════════════════════════════════════════════
        // Phase 6: Capture payment (settle the hold)
        // Phase 6b (Saga Compensation): if capture fails after retries, undo
        // the completed steps in reverse order: cancel the flight, then
        // release the payment hold.
        // ══════════════════════════════════════════════════════════════════
        try
        {
            await ctx.StepAsync(
                async (_, ct) => await PaymentService.CaptureAsync(paymentAuth.AuthorizationId, ct),
                name: "capture-payment",
                config: new StepConfig { RetryStrategy = RetryStrategy.Default });
        }
        catch (StepException)
        {
            await ctx.StepAsync(
                async (_, ct) => await FlightService.CancelAsync(flightConfirmation.ConfirmationId, ct),
                name: "compensate-cancel-flight",
                config: CompensationStepConfig);

            await ctx.StepAsync(
                async (_, ct) => await PaymentService.ReverseAsync(paymentAuth.AuthorizationId, ct),
                name: "compensate-reverse-payment-after-capture-failure",
                config: CompensationStepConfig);

            actions.Add($"Saga compensation: cancelled flight {flightConfirmation.ConfirmationId}");
            actions.Add($"Saga compensation: reversed payment {paymentAuth.AuthorizationId}");

            return await SaveFailedResultAsync(ctx, request.BookingId,
                "Payment capture failed after retries.", actions, "save-capture-failed-result");
        }

        actions.Add("Payment captured");

        // ══════════════════════════════════════════════════════════════════
        // Phase 7: Send confirmation email (best effort)
        // The booking is already paid and confirmed. A failed email must not
        // turn a successful booking into a failed one.
        // ══════════════════════════════════════════════════════════════════
        try
        {
            await ctx.StepAsync(
                async (_, ct) => await NotificationService.SendConfirmationAsync(
                    request.Email, request.BookingId, flightConfirmation, ct),
                name: "send-confirmation-email",
                config: PersistStepConfig);

            actions.Add("Confirmation email sent");
        }
        catch (StepException)
        {
            actions.Add("Confirmation email could not be sent");
        }

        // ══════════════════════════════════════════════════════════════════
        // Phase 8: Persist final result
        // ══════════════════════════════════════════════════════════════════
        var result = new FlightBookingResult(
            request.BookingId, "Confirmed", flightConfirmation,
            availability.FarePrice, null, actions);

        await ctx.StepAsync(
            async (_, ct) => await SaveResultAsync(request.BookingId, result, ct),
            name: "save-result",
            config: PersistStepConfig);

        return result;
    }

    private static async Task<FlightBookingResult> SaveFailedResultAsync(
        IDurableContext ctx, string bookingId, string reason, List<string> actions, string stepName)
    {
        var failedResult = new FlightBookingResult(bookingId, "Failed", null, 0, reason, [..actions]);

        await ctx.StepAsync(
            async (_, ct) => await SaveResultAsync(bookingId, failedResult, ct),
            name: stepName,
            config: PersistStepConfig);

        return failedResult;
    }

    // ─── DynamoDB Helpers ────────────────────────────────────────────────────

    private static async Task SaveCallbackIdAsync(
        string bookingId, string callbackId, CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow;

        await DynamoDbClient.PutItemAsync(new PutItemRequest
        {
            TableName = TableName,
            Item = new Dictionary<string, AttributeValue>
            {
                ["BookingId"] = new() { S = bookingId },
                ["SK"] = new() { S = "CALLBACK#otp" },
                ["CallbackId"] = new() { S = callbackId },
                ["CreatedAt"] = new() { S = now.UtcDateTime.ToString("O", CultureInfo.InvariantCulture) },
                // The callback is useless after its 10-minute timeout; let DynamoDB TTL remove the item.
                ["ExpiresAt"] = new()
                {
                    N = now.AddDays(1).ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture)
                }
            }
        }, ct);
    }

    private static async Task SaveResultAsync(
        string bookingId, FlightBookingResult result, CancellationToken ct)
    {
        var item = new Dictionary<string, AttributeValue>
        {
            ["BookingId"] = new() { S = bookingId },
            ["SK"] = new() { S = "RESULT" },
            ["Status"] = new() { S = result.Status },
            ["TotalCharged"] = new() { N = result.TotalCharged.ToString("F2", CultureInfo.InvariantCulture) },
            ["CompletedAt"] = new() { S = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture) }
        };

        if (result.Flight is not null)
        {
            item["FlightConfirmation"] = new() { S = result.Flight.ConfirmationId };
            item["FlightNumber"] = new() { S = result.Flight.FlightNumber };
        }

        if (result.FailureReason is not null)
            item["FailureReason"] = new() { S = result.FailureReason };

        // A list keeps the order of the audit trail and allows repeated entries.
        if (result.Actions.Count > 0)
            item["Actions"] = new() { L = result.Actions.Select(a => new AttributeValue { S = a }).ToList() };

        await DynamoDbClient.PutItemAsync(new PutItemRequest
        {
            TableName = TableName,
            Item = item
        }, ct);
    }
}
