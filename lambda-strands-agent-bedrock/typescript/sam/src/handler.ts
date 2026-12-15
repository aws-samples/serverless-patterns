import { createAgent } from './agent.js'

type Event = { prompt?: string }

export const handler = async (event: Event) => {
  const prompt = event?.prompt
  if (!prompt || typeof prompt !== 'string') {
    return { statusCode: 400, error: 'Send a JSON payload with a "prompt" string' }
  }

  const agent = createAgent()
  const result = await agent.invoke(prompt)

  return { statusCode: 200, response: String(result) }
}
