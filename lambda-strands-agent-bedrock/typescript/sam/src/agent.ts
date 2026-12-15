import { Agent, tool } from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import z from 'zod'

// Tools are plain TypeScript functions with a Zod schema. The model reads the
// name, description and schema to decide when to call them.
const calculate = tool({
  name: 'calculate',
  description: 'Apply one arithmetic operation to two numbers. Call it once per step for longer sums.',
  inputSchema: z.object({
    a: z.number().describe('The first number'),
    operator: z.enum(['+', '-', '*', '/']).describe('The operation to apply'),
    b: z.number().describe('The second number'),
  }),
  callback: async ({ a, operator, b }) => {
    if (operator === '/' && b === 0) throw new Error('Cannot divide by zero')
    const result =
      operator === '+' ? a + b : operator === '-' ? a - b : operator === '*' ? a * b : a / b
    return `${a} ${operator} ${b} = ${result}`
  },
})

const currentTime = tool({
  name: 'current_time',
  description: 'Get the current date and time in UTC.',
  inputSchema: z.object({}),
  callback: async () => new Date().toISOString(),
})

// Create one agent per invocation, so conversation history never carries over
// between callers that share a warm execution environment.
export function createAgent() {
  return new Agent({
    model: new BedrockModel({ modelId: process.env.MODEL_ID }),
    tools: [calculate, currentTime],
    printer: false,
  })
}
