// Turns the Kafka client.properties file written by refresh_token.sh into a
// KafkaJS client config that authenticates to the self-managed Apache Kafka
// brokers with SASL/OAUTHBEARER.
//
// refresh_token.sh fetches an Amazon Cognito access token for the admin, producer
// or consumer user and embeds it in the properties file as oauth.access.token, so
// the token provider here just returns that token. Each user keeps its own Kafka
// principal, and its own Kafka ACLs.
//
// TLS trusts the brokers' self-signed certificate (kafka.crt on the client
// instance) with Node.js's default hostname verification. The certificate lists
// the broker IPs (10.0.1.10, 10.0.2.10, 10.0.3.10) as subject alternative names,
// and those are the addresses in bootstrap.servers and the ones the brokers
// advertise.
import { readFileSync } from "node:fs";

function loadProperties(path) {
  const props = {};
  for (const raw of readFileSync(path, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return props;
}

export function clientConfig(propertiesFile) {
  const props = loadProperties(propertiesFile);
  const config = { brokers: props["bootstrap.servers"].split(",") };

  // The brokers' self-signed certificate; hostname verification stays on.
  const caCert = process.env.KAFKA_CA_CERT || "/home/ec2-user/kafka.crt";
  config.ssl = { ca: [readFileSync(caCert, "utf-8")] };

  const tokenMatch = (props["sasl.jaas.config"] || "").match(/oauth\.access\.token="([^"]+)"/);
  if (!tokenMatch) {
    throw new Error(`${propertiesFile} has no oauth.access.token; run refresh_token.sh first`);
  }
  const token = tokenMatch[1];
  config.sasl = { mechanism: "oauthbearer", oauthBearerProvider: async () => ({ value: token }) };
  return config;
}
