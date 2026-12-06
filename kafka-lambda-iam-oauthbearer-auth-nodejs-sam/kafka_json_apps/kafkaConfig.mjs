// Turns the Kafka client.properties file written by refresh_token.sh into a
// KafkaJS client config that authenticates to the self-managed brokers with
// SASL/OAUTHBEARER. The token is the AWS STS web identity token that
// refresh_token.sh minted for the admin, producer or consumer role and embedded in
// the properties file's JAAS config, so each client keeps its own Kafka principal.
//
// TLS trusts the brokers' self-signed certificate (the CA PEM on the client
// instance) with hostname verification on. The certificate carries the three broker
// IPs as SANs, the same addresses bootstrap.servers and the advertised listeners
// use, so the default check passes.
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
  const caCert = process.env.KAFKA_CA_CERT || "/home/ec2-user/kafka.crt";
  const tokenMatch = (props["sasl.jaas.config"] || "").match(/oauth\.access\.token="([^"]+)"/);
  if (!tokenMatch) {
    throw new Error(`${propertiesFile} has no oauth.access.token; run refresh_token.sh to write it`);
  }
  const token = tokenMatch[1];
  return {
    brokers: props["bootstrap.servers"].split(","),
    ssl: { ca: [readFileSync(caCert, "utf-8")] },
    sasl: { mechanism: "oauthbearer", oauthBearerProvider: async () => ({ value: token }) },
  };
}
