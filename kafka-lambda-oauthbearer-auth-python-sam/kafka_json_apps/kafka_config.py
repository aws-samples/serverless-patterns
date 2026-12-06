"""Shared helper that turns the Kafka client.properties file written by
refresh_token.sh into kwargs for a kafka-python producer or consumer that
authenticates to the self-managed Apache Kafka brokers with SASL/OAUTHBEARER.

refresh_token.sh fetches an Amazon Cognito access token for the admin, producer
or consumer user and embeds it in the properties file as oauth.access.token, so
the token provider here just returns that token. Each user keeps its own Kafka
principal, and its own Kafka ACLs.

TLS trusts the brokers' self-signed certificate (kafka.crt on the client
instance) with hostname verification on. The certificate lists the broker IPs
(10.0.1.10, 10.0.2.10, 10.0.3.10) as subject alternative names, and those are
the addresses in bootstrap.servers and the ones the brokers advertise.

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


class _StaticTokenProvider(_TokenProviderBase):
    """Returns the Amazon Cognito access token that refresh_token.sh fetched."""

    def __init__(self, token):
        self._token = token

    def token(self):
        return self._token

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
    token_match = re.search(r'oauth\.access\.token="([^"]+)"', props.get("sasl.jaas.config", ""))
    if not token_match:
        raise ValueError(f"{properties_file} has no oauth.access.token; run refresh_token.sh first")
    return {
        "bootstrap_servers": props["bootstrap.servers"].split(","),
        "security_protocol": "SASL_SSL",
        "sasl_mechanism": "OAUTHBEARER",
        "sasl_oauth_token_provider": _StaticTokenProvider(token_match.group(1)),
        # The brokers' self-signed certificate; hostname verification stays on.
        "ssl_cafile": os.environ.get("KAFKA_CA_CERT", "/home/ec2-user/kafka.crt"),
    }
