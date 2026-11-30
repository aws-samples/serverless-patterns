// Envoy's aws_lambda filter (payload_passthrough: false) sends a JSON object with snake_case keys:
// raw_path, method, headers, query_string_parameters, body and is_base64_encoded.
// Envoy turns the returned statusCode, headers and body into the HTTP response.
export const handler = async (event) => {
  console.info(JSON.stringify({ service: process.env.SERVICE_NAME, raw_path: event.raw_path, method: event.method }));
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ service: process.env.SERVICE_NAME, path: event.raw_path, method: event.method }),
  };
};
