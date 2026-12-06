import json
import pathlib

import app

EVENT = json.loads((pathlib.Path(__file__).resolve().parents[1] / "events" / "event.json").read_text())


def test_parse_records():
    messages = app.parse_records(EVENT)
    assert len(messages) == 10
    assert messages[0]["topic"] == "KafkaIamOAuthBearerLambdaTopic"
    assert messages[0]["partition"] == 1
    assert messages[0]["offset"] == 208
    assert messages[0]["timestamp"] == 1790996330920
    assert messages[0]["timestampType"] == "CREATE_TIME"
    assert messages[0]["decodedKey"] == "jthomas@example.org"
    person = json.loads(messages[0]["decodedValue"])
    assert person["firstName"] == "George"
    assert person["lastName"] == "Yang"
    assert person["email"] == "jthomas@example.org"
    assert messages[1]["offset"] == 209
    assert messages[1]["decodedKey"] == "robert96@example.org"


def test_handler_reports_no_failures_without_table(monkeypatch):
    # With no DYNAMODB_TABLE_NAME set, the handler parses/logs but skips DynamoDB.
    monkeypatch.delenv("DYNAMODB_TABLE_NAME", raising=False)
    assert app.lambda_handler(EVENT, None) == {"batchItemFailures": []}


class _FakeTable:
    def __init__(self, fail_offsets=()):
        self.items = []
        self.fail_offsets = set(fail_offsets)

    def put_item(self, Item):
        if Item["offset"] in self.fail_offsets:
            raise RuntimeError("simulated DynamoDB failure")
        self.items.append(Item)


def test_handler_reports_only_failed_records(monkeypatch):
    monkeypatch.setenv("DYNAMODB_TABLE_NAME", "test-table")
    table = _FakeTable(fail_offsets={209})
    monkeypatch.setattr(app, "_table", lambda name: table)
    result = app.lambda_handler(EVENT, None)
    assert result == {"batchItemFailures": [
        {"itemIdentifier": {"partition": "KafkaIamOAuthBearerLambdaTopic-1", "offset": 209}}]}
    assert len(table.items) == 9


def test_payload_fields_do_not_overwrite_metadata(monkeypatch):
    import base64
    monkeypatch.setenv("DYNAMODB_TABLE_NAME", "test-table")
    table = _FakeTable()
    monkeypatch.setattr(app, "_table", lambda name: table)
    payload = json.dumps({"offset": "abc", "topic": "x", "topicPartition": "y",
                          "partition": "z", "firstName": "Ana"})
    record = dict(EVENT["records"][next(iter(EVENT["records"]))][0])
    record["value"] = base64.b64encode(payload.encode()).decode()
    event = {"records": {"KafkaIamOAuthBearerLambdaTopic-1": [record]}}
    assert app.lambda_handler(event, None) == {"batchItemFailures": []}
    item = table.items[0]
    assert item["offset"] == 208
    assert item["topic"] == "KafkaIamOAuthBearerLambdaTopic"
    assert item["partition"] == 1
    assert item["topicPartition"] == "KafkaIamOAuthBearerLambdaTopic-1"
    assert item["firstName"] == "Ana"
