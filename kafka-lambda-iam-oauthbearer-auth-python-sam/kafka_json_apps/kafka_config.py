"""Shared helper that turns the Kafka client.properties file written by
refresh_token.sh into kwargs for a kafka-python producer or consumer that
authenticates to the self-managed brokers with SASL/OAUTHBEARER.

The token is the AWS STS web identity token that refresh_token.sh minted for the
admin, producer or consumer role and embedded in the properties file's JAAS
config, so each client keeps its own Kafka principal.

TLS trusts the brokers' self-signed certificate (the CA PEM on the client
instance) with hostname verification on. The certificate carries the three broker
IPs as SANs, the same addresses bootstrap.servers and the advertised listeners
use, so the default check passes.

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
    """Returns the pre-minted OAUTHBEARER access token (AWS STS web identity token)."""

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
        raise ValueError(f"{properties_file} has no oauth.access.token; run refresh_token.sh to write it")
    return {
        "bootstrap_servers": props["bootstrap.servers"].split(","),
        "security_protocol": "SASL_SSL",
        "sasl_mechanism": "OAUTHBEARER",
        "ssl_cafile": os.environ.get("KAFKA_CA_CERT", "/home/ec2-user/kafka.crt"),
        "sasl_oauth_token_provider": _StaticTokenProvider(token_match.group(1)),
    }
