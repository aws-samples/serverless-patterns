package com.amazonaws.services.lambda.samples.events.msk;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;

import com.amazonaws.services.lambda.runtime.Context;
import com.amazonaws.services.lambda.runtime.events.KafkaEvent;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;

import software.amazon.awssdk.services.dynamodb.model.AttributeValue;


class HandlerMSKTest {
	private static final String kafkaEventJson = "{\n"
			+ "   \"records\":{\n"
			+ "      \"myTopic-0\":[\n"
			+ "         {\n"
			+ "            \"topic\":\"myTopic\",\n"
			+ "            \"partition\":0,\n"
			+ "            \"offset\":250,\n"
			+ "            \"timestamp\":1678072110111,\n"
			+ "            \"timestampType\":\"CREATE_TIME\",\n"
			+ "            \"value\":\"Zg==\",\n"
			+ "            \"headers\":[\n"
			+ "               \n"
			+ "            ]\n"
			+ "         },\n"
			+ "         {\n"
			+ "            \"topic\":\"myTopic\",\n"
			+ "            \"partition\":0,\n"
			+ "            \"offset\":251,\n"
			+ "            \"timestamp\":1678072111086,\n"
			+ "            \"timestampType\":\"CREATE_TIME\",\n"
			+ "            \"value\":\"Zw==\",\n"
			+ "            \"headers\":[\n"
			+ "               \n"
			+ "            ]\n"
			+ "         }\n"
			+ "      ]\n"
			+ "   },\n"
			+ "   \"eventSource\":\"aws:kafka\",\n"
			+ "   \"eventSourceArn\":\"arn:aws:kafka:us-west-2:123456789012:cluster/MSKWorkshopCluster/a93759a9-c9d0-4952-984c-492c6bfa2be8-13\",\n"
			+ "   \"bootstrapServers\":\"b-2.mskworkshopcluster.z9kc4f.c13.kafka.us-west-2.amazonaws.com:9098,b-3.mskworkshopcluster.z9kc4f.c13.kafka.us-west-2.amazonaws.com:9098,b-1.mskworkshopcluster.z9kc4f.c13.kafka.us-west-2.amazonaws.com:9098\"\n"
			+ "}";

	  @Test
	  void invokeTest() {
		Gson gson = new GsonBuilder().setPrettyPrinting().create();
		KafkaEvent event = gson.fromJson(kafkaEventJson, KafkaEvent.class);
	    Context context = new TestContext();
	    HandlerMSK handler = new HandlerMSK();
	    Map<String, Object> result = handler.handleRequest(event, context);
	    assertEquals(Collections.singletonMap("batchItemFailures", Collections.emptyList()), result);
	    assertEquals(handler.listOfMessages.size(), 2);
	    assertEquals(handler.listOfMessages.get(0).getTopic(), "myTopic");
	    assertEquals(handler.listOfMessages.get(0).getPartition(), 0);
	    assertEquals(handler.listOfMessages.get(0).getOffset(), 250L);
	    assertEquals(handler.listOfMessages.get(0).getTimestamp(), 1678072110111L);
	    assertEquals(handler.listOfMessages.get(0).getTimestampType(), "CREATE_TIME");
	    assertEquals(handler.listOfMessages.get(0).getDecodedKey(), "null");
	    assertEquals(handler.listOfMessages.get(0).getDecodedValue(), "f");
	    assertEquals(handler.listOfMessages.get(1).getTopic(), "myTopic");
	    assertEquals(handler.listOfMessages.get(1).getPartition(), 0);
	    assertEquals(handler.listOfMessages.get(1).getOffset(), 251L);
	    assertEquals(handler.listOfMessages.get(1).getTimestamp(), 1678072111086L);
	    assertEquals(handler.listOfMessages.get(1).getTimestampType(), "CREATE_TIME");
	    assertEquals(handler.listOfMessages.get(1).getDecodedKey(), "null");
	    assertEquals(handler.listOfMessages.get(1).getDecodedValue(), "g");
	  }

	  private static String b64(String s) {
		return Base64.getEncoder().encodeToString(s.getBytes(StandardCharsets.UTF_8));
	  }

	  private static String eventWith(String... values) {
		StringBuilder records = new StringBuilder();
		for (int i = 0; i < values.length; i++) {
			if (i > 0) {
				records.append(",");
			}
			records.append("{\"topic\":\"KafkaIamOAuthBearerLambdaTopic\",\"partition\":1,\"offset\":").append(208 + i)
					.append(",\"timestamp\":1790996330920,\"timestampType\":\"CREATE_TIME\",\"key\":\"")
					.append(b64("key-" + i)).append("\",\"value\":\"").append(b64(values[i]))
					.append("\",\"headers\":[]}");
		}
		return "{\"eventSource\":\"aws:SelfManagedKafka\",\"records\":{\"KafkaIamOAuthBearerLambdaTopic-1\":["
				+ records + "]}}";
	  }

	  @Test
	  void reportsOnlyFailedRecords() {
		KafkaEvent event = new Gson().fromJson(
				eventWith("{\"firstName\":\"A\"}", "{\"firstName\":\"B\"}", "{\"firstName\":\"C\"}"),
				KafkaEvent.class);
		List<Map<String, AttributeValue>> written = new ArrayList<Map<String, AttributeValue>>();
		HandlerMSK handler = new HandlerMSK("test-table", item -> {
			if ("209".equals(item.get("offset").n())) {
				throw new RuntimeException("simulated DynamoDB failure");
			}
			written.add(item);
		});
		Map<String, Object> result = handler.handleRequest(event, new TestContext());

		Map<String, Object> itemIdentifier = new HashMap<String, Object>();
		itemIdentifier.put("partition", "KafkaIamOAuthBearerLambdaTopic-1");
		itemIdentifier.put("offset", 209L);
		assertEquals(Collections.singletonMap("batchItemFailures",
				Collections.singletonList(Collections.singletonMap("itemIdentifier", itemIdentifier))), result);
		assertEquals(2, written.size());
	  }

	  @Test
	  void payloadFieldsDoNotOverwriteMetadata() {
		KafkaEvent event = new Gson().fromJson(eventWith("{\"offset\":\"abc\",\"topic\":\"x\","
				+ "\"topicPartition\":\"y\",\"partition\":\"z\",\"firstName\":\"Ana\"}"), KafkaEvent.class);
		List<Map<String, AttributeValue>> written = new ArrayList<Map<String, AttributeValue>>();
		HandlerMSK handler = new HandlerMSK("test-table", written::add);
		Map<String, Object> result = handler.handleRequest(event, new TestContext());

		assertEquals(Collections.singletonMap("batchItemFailures", Collections.emptyList()), result);
		Map<String, AttributeValue> item = written.get(0);
		assertEquals(AttributeValue.fromN("208"), item.get("offset"));
		assertEquals(AttributeValue.fromS("KafkaIamOAuthBearerLambdaTopic"), item.get("topic"));
		assertEquals(AttributeValue.fromN("1"), item.get("partition"));
		assertEquals(AttributeValue.fromS("KafkaIamOAuthBearerLambdaTopic-1"), item.get("topicPartition"));
		assertEquals(AttributeValue.fromS("Ana"), item.get("firstName"));
	  }
}
