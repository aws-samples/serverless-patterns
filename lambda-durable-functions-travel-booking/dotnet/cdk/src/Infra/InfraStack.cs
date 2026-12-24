using System.Diagnostics;
using Amazon.CDK;
using Amazon.CDK.AWS.APIGateway;
using Amazon.CDK.AWS.DynamoDB;
using Amazon.CDK.AWS.Lambda;
using Amazon.CDK.AWS.Logs;
using Amazon.CDK.AWS.SQS;
using Constructs;

namespace Infra;

internal sealed class InfraStack : Stack
{
    internal InfraStack(Construct scope, string id, IStackProps? props = null)
        : base(scope, id, props)
    {
        // ──────────────────────────────────────────────────────────────────
        // Amazon DynamoDB table — stores callback IDs (for testing) and results
        // ──────────────────────────────────────────────────────────────────
        var bookingsTable = new Table(this, "BookingsTable", new TableProps
        {
            PartitionKey = new Amazon.CDK.AWS.DynamoDB.Attribute
            {
                Name = "BookingId",
                Type = AttributeType.STRING
            },
            SortKey = new Amazon.CDK.AWS.DynamoDB.Attribute
            {
                Name = "SK",
                Type = AttributeType.STRING
            },
            BillingMode = BillingMode.PAY_PER_REQUEST,
            Encryption = TableEncryption.AWS_MANAGED,
            // Callback items are useless after the callback timeout; DynamoDB TTL removes them.
            TimeToLiveAttribute = "ExpiresAt",
            RemovalPolicy = RemovalPolicy.DESTROY
        });

        // ──────────────────────────────────────────────────────────────────
        // Log groups with a retention period. Without them, Lambda creates log groups
        // that never expire and that `cdk destroy` leaves behind.
        // ──────────────────────────────────────────────────────────────────
        LogGroup CreateLogGroup(string id) => new(this, id, new LogGroupProps
        {
            Retention = RetentionDays.ONE_WEEK,
            RemovalPolicy = RemovalPolicy.DESTROY
        });

        // ──────────────────────────────────────────────────────────────────
        // Dead-letter queue — the durable function is invoked asynchronously, so
        // a failed invocation would otherwise be lost.
        // ──────────────────────────────────────────────────────────────────
        var bookingDlq = new Queue(this, "BookingFunctionDlq", new QueueProps
        {
            RetentionPeriod = Duration.Days(14),
            Encryption = QueueEncryption.SQS_MANAGED,
            EnforceSSL = true
        });

        // ──────────────────────────────────────────────────────────────────
        // Lambda function — Durable flight booking workflow
        // ──────────────────────────────────────────────────────────────────
        var publishOutputPath = PublishLambdaProject("src/TravelBooking/TravelBooking.csproj");

        var bookingFunction = new Function(this, "BookingFunction", new FunctionProps
        {
            Runtime = Runtime.DOTNET_10,
            Handler = "TravelBooking::TravelBooking.FlightBookingHandler::Handler",
            Code = Code.FromAsset(publishOutputPath),
            MemorySize = 512,
            Architecture = Architecture.X86_64,
            // Timeout limits each replay invocation, not the whole workflow.
            Timeout = Duration.Seconds(60),
            DeadLetterQueue = bookingDlq,
            LogGroup = CreateLogGroup("BookingFunctionLogs"),
            DurableConfig = new DurableConfig
            {
                // Covers the whole execution: up to 10 min callback wait, 2 min timer and step retries.
                ExecutionTimeout = Duration.Minutes(30),
                RetentionPeriod = Duration.Days(7)
            },
            Environment = new Dictionary<string, string>
            {
                ["BOOKINGS_TABLE_NAME"] = bookingsTable.TableName
            },
            Description = "Lambda durable function: flight booking with payment callback and saga compensation (30-min execution timeout)"
        });

        bookingsTable.Grant(bookingFunction, "dynamodb:PutItem");

        // ──────────────────────────────────────────────────────────────────
        // Lambda function — Booking starter (thin proxy for Amazon API Gateway)
        // Receives the HTTP request, invokes the durable function async,
        // and returns 202 immediately.
        // ──────────────────────────────────────────────────────────────────
        var bookingStarterFunction = new Function(this, "BookingStarterFunction", new FunctionProps
        {
            Runtime = Runtime.DOTNET_10,
            Handler = "TravelBooking::TravelBooking.BookingStarterHandler::Handler",
            Code = Code.FromAsset(publishOutputPath),
            MemorySize = 256,
            Architecture = Architecture.X86_64,
            // Keep below the 29-second API Gateway integration timeout.
            Timeout = Duration.Seconds(10),
            LogGroup = CreateLogGroup("BookingStarterFunctionLogs"),
            Environment = new Dictionary<string, string>
            {
                ["BOOKING_FUNCTION_ARN"] = bookingFunction.CurrentVersion.FunctionArn
            },
            Description = "Booking starter — invokes durable workflow async and returns 202"
        });

        bookingFunction.CurrentVersion.GrantInvoke(bookingStarterFunction);

        // ──────────────────────────────────────────────────────────────────
        // Lambda function — Payment callback handler
        // Payment gateway calls this after user completes OTP verification.
        // It simply forwards the confirmation to resume the durable function.
        // ──────────────────────────────────────────────────────────────────
        var paymentCallbackFunction = new Function(this, "PaymentCallbackFunction", new FunctionProps
        {
            Runtime = Runtime.DOTNET_10,
            Handler = "TravelBooking::TravelBooking.PaymentCallbackHandler::Handler",
            Code = Code.FromAsset(publishOutputPath),
            MemorySize = 256,
            Architecture = Architecture.X86_64,
            Timeout = Duration.Seconds(10),
            LogGroup = CreateLogGroup("PaymentCallbackFunctionLogs"),
            Description = "Payment callback — resumes the durable booking workflow when payment gateway confirms"
        });

        // Allow the callback function to resume the durable workflow
        paymentCallbackFunction.AddToRolePolicy(new Amazon.CDK.AWS.IAM.PolicyStatement(
            new Amazon.CDK.AWS.IAM.PolicyStatementProps
            {
                Actions =
                [
                    "lambda:SendDurableExecutionCallbackSuccess",
                    "lambda:SendDurableExecutionCallbackFailure"
                ],
                // ":*" matches every version, so callbacks for executions that started on an
                // older version still work after a new deployment.
                Resources = [$"{bookingFunction.FunctionArn}:*"]
            }));

        // ──────────────────────────────────────────────────────────────────
        // Amazon API Gateway REST API
        //   POST /bookings                          → start booking
        //   POST /bookings/payment-confirmation     → payment gateway confirms
        // ──────────────────────────────────────────────────────────────────
        // NOTE: This API is unauthenticated to keep the sample easy to test.
        // For real workloads, add an authorizer (for example an Amazon Cognito user pool authorizer)
        // and consider attaching an AWS WAF web ACL to the stage.
        var api = new RestApi(this, "BookingApi", new RestApiProps
        {
            RestApiName = "FlightBookingApi",
            Description = "Flight booking API",
            DeployOptions = new StageOptions { ThrottlingRateLimit = 10, ThrottlingBurstLimit = 20 }
        });

        var bookingsResource = api.Root.AddResource("bookings");
        bookingsResource.AddMethod("POST", new LambdaIntegration(bookingStarterFunction));

        // NOTE: This endpoint is unauthenticated to keep the sample easy to test.
        // For real workloads, authenticate the payment gateway before resuming the workflow:
        //  - verify an HMAC signature of the request body with a shared secret stored in AWS Secrets Manager, or
        //  - use a Lambda REQUEST authorizer, IAM (SigV4) authorization, or mutual TLS on a custom domain.
        // Treat the callback ID as a secret: anyone who holds it can resume the execution.
        var paymentConfirmResource = bookingsResource.AddResource("payment-confirmation");
        paymentConfirmResource.AddMethod("POST", new LambdaIntegration(paymentCallbackFunction));

        // ──────────────────────────────────────────────────────────────────
        // Outputs
        // ──────────────────────────────────────────────────────────────────
        _ = new CfnOutput(this, "ApiUrl", new CfnOutputProps
        {
            Value = api.Url!,
            Description = "API base URL"
        });

        _ = new CfnOutput(this, "BookingsEndpoint", new CfnOutputProps
        {
            Value = $"{api.Url}bookings",
            Description = "POST to start a booking"
        });

        _ = new CfnOutput(this, "PaymentCallbackEndpoint", new CfnOutputProps
        {
            Value = $"{api.Url}bookings/payment-confirmation",
            Description = "POST to confirm payment (callback token in request body)"
        });

        _ = new CfnOutput(this, "BookingsTableName", new CfnOutputProps
        {
            Value = bookingsTable.TableName,
            Description = "Amazon DynamoDB table — query for callback ID and results"
        });

        _ = new CfnOutput(this, "BookingFunctionArn", new CfnOutputProps
        {
            Value = bookingFunction.FunctionArn,
            Description = "ARN of the durable booking function"
        });
    }

    private static string PublishLambdaProject(string projectPath)
    {
        var fullProjectPath = ResolveProjectPath(projectPath);
        var publishDir = Path.Combine(
            Path.GetDirectoryName(fullProjectPath)!,
            "bin", "Release", "net10.0", "publish");

        // Remove output from earlier publishes so stale files are not packaged.
        if (Directory.Exists(publishDir))
        {
            Directory.Delete(publishDir, recursive: true);
        }

        var startInfo = new ProcessStartInfo
        {
            FileName = "dotnet",
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var arg in new[]
        {
            "publish", fullProjectPath, "-c", "Release",
            "-r", "linux-x64", // matches Architecture.X86_64 on the functions
            "--self-contained", "false", "-o", publishDir
        })
        {
            startInfo.ArgumentList.Add(arg);
        }

        using var process = Process.Start(startInfo)
            ?? throw new InvalidOperationException("Failed to start dotnet publish process.");

        // Read both streams asynchronously: if one pipe buffer fills while the other
        // is being read, dotnet publish blocks and synth hangs.
        var stdoutTask = process.StandardOutput.ReadToEndAsync();
        var stderrTask = process.StandardError.ReadToEndAsync();
        process.WaitForExit();
        var stdout = stdoutTask.GetAwaiter().GetResult();
        var stderr = stderrTask.GetAwaiter().GetResult();

        if (process.ExitCode != 0)
        {
            throw new InvalidOperationException(
                $"dotnet publish failed for '{fullProjectPath}' (exit code {process.ExitCode}):\n{stderr}\n{stdout}");
        }

        return publishDir;
    }

    // Finds the project relative to the compiled Infra assembly, so synth works from any directory.
    private static string ResolveProjectPath(string relativeProjectPath)
    {
        // relativeProjectPath is "src/TravelBooking/TravelBooking.csproj"; search upward for the "src" parent.
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, relativeProjectPath);
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }

        return Path.GetFullPath(relativeProjectPath);
    }
}
