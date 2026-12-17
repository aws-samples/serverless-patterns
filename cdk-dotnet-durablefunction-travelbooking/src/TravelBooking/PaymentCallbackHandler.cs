using System.Text;
using System.Text.Json;
using Amazon.Lambda;
using Amazon.Lambda.APIGatewayEvents;
using Amazon.Lambda.Core;
using Amazon.Lambda.Model;

namespace TravelBooking;

/// <summary>
/// Payment confirmation callback handler.
///
/// NOTE: This endpoint is unauthenticated to keep the sample easy to test.
/// For real workloads, authenticate the payment gateway before resuming the workflow:
///  - verify an HMAC signature of the request body with a shared secret stored in AWS Secrets Manager, or
///  - use a Lambda REQUEST authorizer, IAM (SigV4) authorization, or mutual TLS on a custom domain.
/// Treat the callback ID as a secret: anyone who holds it can resume the execution.
///
/// The payment gateway calls this endpoint after the user completes
/// OTP verification on the gateway's side. This resumes the suspended
/// durable function so booking can proceed.
///
/// Route: POST /bookings/payment-confirmation
/// Body:  { "CallbackId": "...", "Status": "Confirmed", "TransactionRef": "TXN-abc123" }
///
/// The callback token is passed in the request body (not as a URL path parameter)
/// because the token is a binary blob that contains characters like '/' and '+'
/// which break Amazon API Gateway path routing.
/// </summary>
public sealed class PaymentCallbackHandler
{
    private static readonly IAmazonLambda LambdaClient = new AmazonLambdaClient();

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true
    };

    public async Task<APIGatewayProxyResponse> Handler(
        APIGatewayProxyRequest request, ILambdaContext context)
    {
        if (string.IsNullOrWhiteSpace(request.Body))
        {
            return Response(400, new { message = "Request body is required." });
        }

        PaymentCallbackRequest? callbackRequest;
        try
        {
            callbackRequest = JsonSerializer.Deserialize<PaymentCallbackRequest>(request.Body, JsonOptions);
        }
        catch (JsonException)
        {
            return Response(400, new { message = "Request body is not valid JSON." });
        }

        if (callbackRequest is null || string.IsNullOrWhiteSpace(callbackRequest.CallbackId))
        {
            return Response(400, new { message = "CallbackId is required in the request body." });
        }

        var isConfirmed = string.Equals(callbackRequest.Status, "Confirmed", StringComparison.OrdinalIgnoreCase);
        var isDeclined = string.Equals(callbackRequest.Status, "Declined", StringComparison.OrdinalIgnoreCase);

        if (!isConfirmed && !isDeclined)
        {
            return Response(400, new { message = "Status must be 'Confirmed' or 'Declined'." });
        }

        if (isConfirmed && string.IsNullOrWhiteSpace(callbackRequest.TransactionRef))
        {
            return Response(400, new { message = "TransactionRef is required when Status is 'Confirmed'." });
        }

        try
        {
            if (isConfirmed)
            {
                // Resume the workflow with a successful result. The durable function
                // deserializes this payload as a PaymentConfirmation and continues.
                var confirmationPayload = JsonSerializer.Serialize(new PaymentConfirmation(
                    "Confirmed",
                    callbackRequest.TransactionRef!));

                await LambdaClient.SendDurableExecutionCallbackSuccessAsync(
                    new SendDurableExecutionCallbackSuccessRequest
                    {
                        CallbackId = callbackRequest.CallbackId,
                        Result = new MemoryStream(Encoding.UTF8.GetBytes(confirmationPayload))
                    });

                context.Logger.LogInformation("Payment confirmed via callback.");

                return Response(200, new
                {
                    message = "Payment confirmed. Booking will proceed.",
                    transactionRef = callbackRequest.TransactionRef
                });
            }

            // Payment was declined by the gateway. Resume the workflow through its
            // failure path. Inside the workflow this surfaces as a CallbackFailedException,
            // which the booking handler catches and treats as "no funds held".
            await LambdaClient.SendDurableExecutionCallbackFailureAsync(
                new SendDurableExecutionCallbackFailureRequest
                {
                    CallbackId = callbackRequest.CallbackId,
                    Error = new ErrorObject
                    {
                        ErrorType = "PaymentDeclined",
                        ErrorMessage = "Payment was declined by the gateway."
                    }
                });

            context.Logger.LogInformation("Payment declined via callback.");

            return Response(200, new
            {
                message = "Payment declined. Booking will be cancelled.",
                status = "Declined"
            });
        }
        // Fully qualified: Amazon.Lambda.DurableExecution also defines a CallbackTimeoutException.
        catch (Amazon.Lambda.Model.CallbackTimeoutException)
        {
            return Response(410, new { message = "Callback expired or already completed." });
        }
        catch (Amazon.Lambda.Model.ResourceNotFoundException)
        {
            return Response(404, new { message = "Unknown callback." });
        }
        catch (Amazon.Lambda.Model.InvalidParameterValueException)
        {
            return Response(400, new { message = "Invalid CallbackId." });
        }
        catch (Amazon.Lambda.Model.TooManyRequestsException)
        {
            return Response(429, new { message = "Too many requests. Please retry." });
        }
    }

    private static APIGatewayProxyResponse Response(int statusCode, object body) =>
        new()
        {
            StatusCode = statusCode,
            Body = JsonSerializer.Serialize(body),
            Headers = new Dictionary<string, string> { ["Content-Type"] = "application/json" }
        };
}
