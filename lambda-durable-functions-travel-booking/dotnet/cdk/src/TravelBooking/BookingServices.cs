using System.Security.Cryptography;
using System.Text;

namespace TravelBooking;

/// <summary>
/// Checks flight availability and current fare.
/// In production: calls a GDS (Global Distribution System) or airline API.
/// </summary>
internal static class AvailabilityService
{
    public static Task<AvailabilityResult> CheckFlightAsync(FlightDetails flight, CancellationToken ct)
    {
        // "FULL" origin simulates no availability
        if (flight.Origin.Equals("FULL", StringComparison.OrdinalIgnoreCase))
            return Task.FromResult(new AvailabilityResult(false, 0, "No seats available on requested route."));

        var price = Math.Round(250m + Random.Shared.Next(100, 800), 2);
        return Task.FromResult(new AvailabilityResult(true, price, null));
    }
}

/// <summary>
/// Payment gateway mock. Authorize holds funds, Capture settles, Reverse releases.
/// Steps can run more than once (retries, interrupted checkpoints), so a real gateway
/// call must carry an idempotency key. The mock derives its IDs from the key, which
/// makes a repeated call return the same authorization instead of a second hold.
/// </summary>
internal static class PaymentService
{
    public static Task<PaymentAuthResult> AuthorizeAsync(
        PaymentInfo payment, decimal amount, string idempotencyKey, CancellationToken ct)
    {
        var authId = $"AUTH-{ShortHash(idempotencyKey)}";
        return Task.FromResult(new PaymentAuthResult(authId, "Authorized", amount));
    }

    public static Task CaptureAsync(string authorizationId, CancellationToken ct)
        => Task.CompletedTask; // Settle the hold

    public static Task ReverseAsync(string authorizationId, CancellationToken ct)
        => Task.CompletedTask; // Release the hold, funds returned

    internal static string ShortHash(string value) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)))[..8];
}

/// <summary>
/// Flight booking service mock.
/// In production: calls airline reservation system, passing the idempotency key
/// so that a retried call does not create a second reservation.
/// </summary>
internal static class FlightService
{
    public static Task<FlightConfirmation> BookAsync(
        FlightDetails flight, string idempotencyKey, decimal price, CancellationToken ct)
    {
        // "FAIL" origin simulates airline rejecting reservation after payment
        if (flight.Origin.Equals("FAIL", StringComparison.OrdinalIgnoreCase))
            return Task.FromResult(new FlightConfirmation("", "Failed", "", 0));

        var hash = PaymentService.ShortHash(idempotencyKey);
        var flightNumber = $"AW{100 + Convert.ToInt32(hash[..3], 16) % 900}";

        return Task.FromResult(new FlightConfirmation($"FL-{hash}", "Confirmed", flightNumber, price));
    }

    public static Task CancelAsync(string confirmationId, CancellationToken ct)
        => Task.CompletedTask; // Release the seat
}

/// <summary>
/// Email/notification service mock.
/// In production: Amazon Simple Email Service (Amazon SES) or Amazon Simple Notification Service
/// (Amazon SNS) with a deep link for seat selection.
/// </summary>
internal static class NotificationService
{
    public static Task SendConfirmationAsync(
        string email, string bookingId, FlightConfirmation flight, CancellationToken ct)
        => Task.CompletedTask;
}
