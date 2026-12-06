// Turns the Kafka client.properties file written by refresh_token.sh into a
// KafkaJS client config that authenticates to Amazon MSK with IAM.
//
// KafkaJS has no AWS_MSK_IAM mechanism, so the clients use SASL/OAUTHBEARER,
// which Amazon MSK also accepts on its IAM listener (:9098): the token is minted
// on demand by the aws-msk-iam-sasl-signer-js library, as the IAM role named in
// the properties file's awsRoleArn, so each client keeps its own IAM principal.
//
// TLS uses Node.js's default trust store with hostname verification on. Amazon MSK
// brokers present publicly trusted Amazon certificates for the broker host names
// in bootstrap.servers, so no CA file or hostname override is needed.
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
  const region = process.env.AWS_REGION || "us-west-2";
  // Sign as the role in the JAAS config's awsRoleArn (admin, producer or
  // consumer), so authorization differs per role.
  const roleMatch = (props["sasl.jaas.config"] || "").match(/awsRoleArn="([^"]+)"/);
  return {
    brokers: props["bootstrap.servers"].split(","),
    ssl: true,
    sasl: {
      mechanism: "oauthbearer",
      oauthBearerProvider: async () => {
        const signer = await import("aws-msk-iam-sasl-signer-js");
        const { token } = roleMatch
          ? await signer.generateAuthTokenFromRole({ region, awsRoleArn: roleMatch[1] })
          : await signer.generateAuthToken({ region });
        return { value: token };
      },
    },
  };
}
