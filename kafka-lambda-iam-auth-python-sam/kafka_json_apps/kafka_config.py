"""Shared helper that turns the Kafka client.properties file written by
refresh_token.sh into kwargs for a kafka-python producer or consumer that
authenticates to Amazon MSK with IAM.

kafka-python has no AWS_MSK_IAM mechanism, so the clients use SASL/OAUTHBEARER,
which Amazon MSK also accepts on its IAM listener (:9098): the token is minted on
demand by the AWS MSK IAM SASL signer, as the IAM role named in the properties
file's awsRoleArn, so each client keeps its own IAM principal.

TLS uses the default system trust store with hostname verification on. Amazon MSK
brokers present publicly trusted Amazon certificates for the broker host names in
bootstrap.servers, so no CA file or hostname override is needed.

Requires kafka-python < 3 (the 2.x line), whose SASL/OAUTHBEARER support takes a
``sasl_oauth_token_provider`` implementing ``AbstractTokenProvider``. The 3.x
rewrite dropped that parameter, so pin ``kafka-python<3`` (see requirements.txt).
"""
import os
import re

try:
    # kafka-python OAUTHBEARER token-provider base class. Its location moved
    # between 2.x releases: kafka.sasl.oauth (>= 2.1) and kafka.oauth.abstract
    # (2.0.x). Try both.
    from kafka.sasl.oauth import AbstractTokenProvider as _TokenProviderBase
except Exception:
    try:
        from kafka.oauth.abstract import AbstractTokenProvider as _TokenProviderBase
    except Exception:  # kafka not importable (e.g. isolated unit test) - degrade gracefully
        class _TokenProviderBase:  # noqa: D401 - minimal stand-in
            pass


class _MskTokenProvider(_TokenProviderBase):
    """Mints an Amazon MSK IAM OAUTHBEARER token via the AWS signer, optionally as a role."""

    def __init__(self, region, role_arn=None):
        self.region = region
        self.role_arn = role_arn

    def token(self):
        from aws_msk_iam_sasl_signer import MSKAuthTokenProvider
        if self.role_arn:
            token, _ = MSKAuthTokenProvider.generate_auth_token_from_role_arn(self.region, self.role_arn)
        else:
            token, _ = MSKAuthTokenProvider.generate_auth_token(self.region)
        return token

    def extensions(self):
        return {}


def load_properties(path):
    """Parse a Java-style key=value .properties file into a dict."""
    props = {}
    with open(path) as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            props[key.strip()] = value.strip()
    return props


def client_kwargs(properties_file):
    """Build the common kafka-python connection kwargs from the properties file."""
    props = load_properties(properties_file)
    region = os.environ.get("AWS_REGION", "us-west-2")
    # Sign as the role in the JAAS config's awsRoleArn (admin, producer or
    # consumer), so authorization differs per role.
    role_match = re.search(r'awsRoleArn="([^"]+)"', props.get("sasl.jaas.config", ""))
    return {
        "bootstrap_servers": props["bootstrap.servers"].split(","),
        "security_protocol": "SASL_SSL",
        "sasl_mechanism": "OAUTHBEARER",
        "sasl_oauth_token_provider": _MskTokenProvider(
            region, role_match.group(1) if role_match else None),
    }
