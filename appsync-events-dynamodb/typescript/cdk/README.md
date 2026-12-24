# AWS AppSync Events subscribe authorization with an Amazon DynamoDB membership table

This pattern deploys an AWS AppSync Events API whose `onSubscribe` handler looks up the caller in an Amazon DynamoDB table of channel members and refuses the subscription with `util.unauthorized()` when there is no item for that channel and user. The `onPublish` handler saves each event to a second DynamoDB table before AWS AppSync broadcasts it. Callers sign in with an Amazon Cognito user pool. Both handlers use AWS AppSync DynamoDB data sources, so the template has no AWS Lambda function.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/appsync-events-dynamodb-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Node.js](https://nodejs.org/en/download/) 22 or later (`scripts/subscribe.mjs` uses the built-in `WebSocket` class, which Node.js enables by default from version 22); check with `node --version`
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs, so no global install is needed.
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [curl](https://curl.se/) and `openssl` installed (Testing)

## Supported Regions

The stack takes the Region from your AWS CLI configuration. Nothing in it is Region specific. The [AWS AppSync Events launch post](https://aws.amazon.com/blogs/mobile/announcing-aws-appsync-events-serverless-websocket-apis/) says the feature is available in all Regions where AWS AppSync is available; check the [AWS AppSync endpoints and quotas](https://docs.aws.amazon.com/general/latest/gr/appsync.html) page for your Region.

## How it works

1. Users sign in to the Amazon Cognito user pool, which has no self sign-up. The Events API accepts a token from the user pool (this README uses the ID token) for the connection, for subscribing and for publishing, and no other authorization mode.
2. When a client subscribes to a channel in the `chat` namespace, `onSubscribe` (`handlers/chat.js`) reads the item `(channel, username)` from the members table with `ddb.get` and a strongly consistent read. The username is `ctx.identity.username`, which AWS AppSync takes from the `cognito:username` claim. The response function calls `util.unauthorized()` unless the item for that exact channel and user came back, so a non-member gets a `subscribe_error` message.
3. When a client publishes, `onPublish` writes the events to the events table with `ddb.batchPut` and returns them for broadcast. If the write call returns an error, `util.error` rejects the whole publish request: the publisher gets an error response and nothing from that request is broadcast.
4. A Cognito group claim could gate a channel as well, but it only changes when the user gets a new token. Membership here is a table item per channel and user, so an administrator can add or remove it at any time and the next subscribe sees it.
5. Each data source role trusts `appsync.amazonaws.com` with `aws:SourceAccount` and `aws:SourceArn` conditions and allows one action on one table: `dynamodb:GetItem` on the members table, `dynamodb:BatchWriteItem` on the events table.
6. `ddb.get` uses the table of its data source, so the members table name is not in the code. `ddb.batchPut` names its table in the request, so the stack replaces a placeholder in `handlers/chat.js` with the generated events table name when it synthesizes the template.

## Important Notes

* The membership check runs when a client subscribes. Deleting a member item does not close that user's open subscription; the user's next subscribe is refused. Members are keyed by the Amazon Cognito user name, which Amazon Cognito can reuse after a user is deleted, so delete a user's member items when you delete the user ([Working with user attributes](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html)).
* Only subscribing is gated. Any signed-in user of the pool can publish to any channel in the `chat` namespace, and the events table has no expiry: items stay until you destroy the stack.
* The Events endpoints are public URLs, and every call needs a token from this user pool. Users are created by an administrator.
* The app client allows the `USER_PASSWORD_AUTH` flow so that the AWS CLI can sign in during Testing. In an application, use another sign-in flow such as the hosted UI or SRP.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/appsync-events-dynamodb/typescript/cdk
    ```

2. Install dependencies:
    ```bash
    npm install
    ```

3. Bootstrap the account and Region once, then deploy. The deploy ends by printing the stack outputs that Testing step 1 reads:
    ```bash
    npx cdk bootstrap
    npx cdk deploy
    ```

## Testing

1. Run steps 1 to 9 from the pattern folder in one shell, because later steps use the variables set here and the password from step 2. Read the AWS CloudFormation stack outputs (`HttpEndpoint`, `RealtimeEndpoint`, `UserPoolId`, `UserPoolClientId`, `MembersTableName`, `EventsTableName`):
    ```bash
    STACK=AppSyncEventsDynamoDbStack
    out() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    HTTP_URL=$(out HttpEndpoint); REALTIME_URL=$(out RealtimeEndpoint)
    POOL=$(out UserPoolId); CLIENT=$(out UserPoolClientId)
    MEMBERS=$(out MembersTableName); EVENTS=$(out EventsTableName)
    ```

2. Create the users alice and bob with a temporary shared password:
    ```bash
    PASSWORD="Tmp-$(openssl rand -hex 8)-Aa1"
    for U in alice bob; do
      aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$U" --message-action SUPPRESS --query User.Username --output text
      aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$U" --password "$PASSWORD" --permanent
    done
    ```

3. Make alice, and only alice, a member of `/chat/room1`:
    ```bash
    aws dynamodb put-item --table-name "$MEMBERS" --item '{"channel":{"S":"/chat/room1"},"username":{"S":"alice"}}'
    ```

4. Get an ID token for each user (tokens last one hour by default):
    ```bash
    token() { aws cognito-idp initiate-auth --auth-flow USER_PASSWORD_AUTH --client-id "$CLIENT" --auth-parameters "USERNAME=$1,PASSWORD=$PASSWORD" --query AuthenticationResult.IdToken --output text; }
    ALICE=$(token alice); BOB=$(token bob)
    ```

5. Subscribe as bob, who has no member item. Expected: a `connection_ack` frame, then a `subscribe_error` frame for `sub-1`, and no `subscribe_success`:
    ```bash
    ID_TOKEN="$BOB" node scripts/subscribe.mjs "$HTTP_URL" "$REALTIME_URL" /chat/room1 10
    ```

6. Subscribe as alice in the background, publish one event as alice, then print what alice's subscription received. Expected: `subscribe_success`, a publish response with HTTP status `200`, and a `data` frame that carries `hello from alice`:
    ```bash
    LOG=$(mktemp)
    ID_TOKEN="$ALICE" node scripts/subscribe.mjs "$HTTP_URL" "$REALTIME_URL" /chat/room1 20 > "$LOG" &
    sleep 5
    curl -s -w '\nHTTP %{http_code}\n' -X POST "$HTTP_URL" -H "Authorization: $ALICE" -H 'Content-Type: application/json' \
      -d '{"channel":"/chat/room1","events":["{\"text\":\"hello from alice\"}"]}'
    wait
    cat "$LOG"; rm "$LOG"
    ```

7. Read the event back from the events table. Expected: one item with `publisher` `alice`, a `receivedAt` timestamp and the payload text:
    ```bash
    aws dynamodb query --table-name "$EVENTS" --key-condition-expression 'channel = :c' --expression-attribute-values '{":c":{"S":"/chat/room1"}}' --query Items --output json
    ```

8. Remove alice's member item and subscribe as alice again. Expected: `subscribe_error`, because the only change since step 6 is the missing item:
    ```bash
    aws dynamodb delete-item --table-name "$MEMBERS" --key '{"channel":{"S":"/chat/room1"},"username":{"S":"alice"}}'
    ID_TOKEN="$ALICE" node scripts/subscribe.mjs "$HTTP_URL" "$REALTIME_URL" /chat/room1 10
    ```

9. Publish without a token. Expected: `401`:
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' -X POST "$HTTP_URL" -H 'Content-Type: application/json' -d '{"channel":"/chat/room1","events":["\"x\""]}'
    ```

## Cleanup

1. Delete the stack. This permanently deletes both DynamoDB tables with their items, and the Amazon Cognito user pool with its users:
    ```bash
    npx cdk destroy
    ```

2. Confirm the stack is gone (the command should report that the stack does not exist). The stack creates no log groups (AWS AppSync API logging is off, so handler errors are not logged) and nothing outside the stack:
    ```bash
    aws cloudformation describe-stacks --stack-name AppSyncEventsDynamoDbStack
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
