output "gateway_id" {
  description = "ID of the AgentCore gateway."
  value       = aws_bedrockagentcore_gateway.tools.gateway_id
}

output "gateway_url" {
  description = "MCP endpoint of the AgentCore gateway."
  value       = aws_bedrockagentcore_gateway.tools.gateway_url
}

output "target_id" {
  description = "ID of the gateway target that points to the Lambda function."
  value       = aws_bedrockagentcore_gateway_target.city_tools.target_id
}

output "function_name" {
  description = "Name of the Lambda function that runs the tools."
  value       = aws_lambda_function.tools.function_name
}
