import { util } from '@aws-appsync/utils'
import * as ddb from '@aws-appsync/utils/dynamodb'

// The stack replaces this placeholder with the name of the events table when it synthesizes the template.
const EVENTS_TABLE = '__EVENTS_TABLE__'

// Canonical channel path such as /chat/room1, the same value that the members table uses as its key.
const channelOf = (ctx) => `/${ctx.info.channel.segments.join('/')}`

// Runs once when a client subscribes. The data source is the members table.
export const onSubscribe = {
  request(ctx) {
    // A strongly consistent read, so a member whose item was just deleted is refused on the next subscribe.
    return ddb.get({ key: { channel: channelOf(ctx), username: ctx.identity.username }, consistentRead: true })
  },
  response(ctx) {
    if (ctx.error) {
      util.error('Membership lookup failed', 'MembershipLookupError')
    }
    // Only an item for this exact channel and user lets the subscription through.
    if (!ctx.result || ctx.result.channel !== channelOf(ctx) || ctx.result.username !== ctx.identity.username) {
      util.unauthorized()
    }
  },
}

// Runs on every publish. The data source is the events table.
export const onPublish = {
  request(ctx) {
    const channel = channelOf(ctx)
    const receivedAt = util.time.nowISO8601()
    const items = ctx.events.map(({ id, payload }) => ({ channel, id, publisher: ctx.identity.username, receivedAt, payload }))
    return ddb.batchPut({ tables: { [EVENTS_TABLE]: items } })
  },
  response(ctx) {
    if (ctx.error) {
      util.error('Saving the events failed', 'EventsWriteError')
    }
    return ctx.events // broadcast the events after the write call returned without an error
  },
}
