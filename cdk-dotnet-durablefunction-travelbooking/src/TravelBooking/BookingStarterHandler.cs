using System.Text.Json;
using System.Text.RegularExpressions;
using Amazon.Lambda;
using Amazon.Lambda.APIGatewayEvents;
using Amazon.Lambda.Core;
using Amazon.Lambda.Model;

namespace TravelBooking;

/// <summary>
/// Thin starter function that receives the Amazon API Gateway request,
/// validates the booking payload, invokes the durable booking
/// workflow asynchronously, and returns immediately to the client.
///
/// Route: POST /bookings
/// </summary>
public sealed class BookingStarterHandler
{
    private static readonly IAmazonLambda LambdaClient = new AmazonLambdaClient();

    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };

    private static readonly Regex BookingIdPattern = new("^[A-Za-z0-9_-]{1,64}$", RegexOptions.Compiled);

    private static readonly string BookingFunctionArn =
        System.Environment.GetEnvironmentVariable("BOOKING_FUNCTION_ARN")
        ?? throw new InvalidOperationException("BOOKING_FUNCTION_ARN environment variable is not set.");

    public async Task<APIGatewayProxyResponse> Handler(
        APIGatewayProxyRequest request, ILambdaContext context)
    {
        if (string.IsNullOrWhiteSpace(request.Body))
        {
            return Response(400, new { message = "Request body is required." });
        }

        FlightBookingRequest? bookingRequest;
        try
        {
            bookingRequest = JsonSerializer.Deserialize<FlightBookingRequest>(request.Body, JsonOptions);
        }
        catch (JsonException)
        {
            return Response(400, new { message = "Request body is not valid JSON." });
        }

        if (bookingRequest is null || string.IsNullOrWhiteSpace(bookingRequest.BookingId)
            || string.IsNullOrWhiteSpace(bookingRequest.Email) || bookingRequest.Flight is null
            || string.IsNullOrWhiteSpace(bookingRequest.Flight.Origin) || bookingRequest.Payment is null)
        {
            return Response(400, new { message = "BookingId, Email, Flight and Payment are required." });
        }

        // The BookingId becomes the durable execution name (1-64 characters of [A-Za-z0-9_-]).
        if (!BookingIdPattern.IsMatch(bookingRequest.BookingId))
        {
            return Response(400, new { message = "BookingId must be 1-64 characters of [A-Za-z0-9_-]." });
        }

        context.Logger.LogInformation($"Starting booking workflow for {bookingRequest.BookingId}");

        try
        {
            var invokeResponse = await LambdaClient.InvokeAsync(new InvokeRequest
            {
                FunctionName = BookingFunctionArn,
                InvocationType = InvocationType.Event,
                // Idempotent start: a retry with the same BookingId and payload returns the
                // existing execution instead of starting a second booking.
                DurableExecutionName = bookingRequest.BookingId,
                // Canonical payload, identical on every retry of the same request.
                Payload = JsonSerializer.Serialize(bookingRequest)
            });

            if (invokeResponse.StatusCode != 202)
            {
                return Response(502, new { message = "Could not start the booking workflow." });
            }
        }
        catch (DurableExecutionAlreadyStartedException)
        {
            return Response(409, new { message = "A booking with this BookingId already exists with different details." });
        }
        catch (AmazonLambdaException ex)
        {
            context.Logger.LogError($"Invoke failed: {ex.ErrorCode}");
            return Response(503, new { message = "Could not start the booking workflow. Please retry." });
        }

        context.Logger.LogInformation($"Durable execution started for booking {bookingRequest.BookingId}");

        return Response(202, new
        {
            message = "Booking workflow started. The workflow is now waiting for payment confirmation.",
            bookingId = bookingRequest.BookingId
        });
    }

    private static APIGatewayProxyResponse Response(int statusCode, object body) =>
        new()
        {
            StatusCode = statusCode,
            Body = JsonSerializer.Serialize(body),
            Headers = new Dictionary<string, string> { ["Content-Type"] = "application/json" }
        };
}
