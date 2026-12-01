import assert from 'node:assert'

function mockRequest(body, ip = '127.0.0.1') {
  return {
    json: async () => body,
    headers: {
      get: (name) => (name === 'x-forwarded-for' ? ip : undefined)
    }
  }
}

import { POST } from '../app/api/chatbot/route.js'

async function run() {
  // Exercise a successful answer without contacting the model service.
  process.env.GEMINI_API_KEY = 'test-only'
  globalThis.fetch = async () => Response.json({
    candidates: [{ content: { parts: [{ text: 'Open Call-Out to submit an absence request.' }] } }]
  })
  const res = await POST(mockRequest({ question: 'How do I handle a shift callout?' }))
  assert.equal(res.status, 200, 'valid question should return 200')
  const json = await res.json()
  assert.ok(typeof json.question === 'string', 'question should be a string')
  assert.ok(Array.isArray(json.sources), 'sources should be an array')
  assert.ok(typeof json.placeholder === 'boolean', 'placeholder should be a boolean')
  assert.ok(
    typeof json.answer === 'string' || typeof json.error === 'string',
    'response should have an answer or an error'
  )
  if (json.error) {
    assert.ok(typeof json.errorCode === 'string', 'error response should have errorCode')
    console.log('PASS api: error response shape (no GEMINI_API_KEY configured)')
  } else {
    assert.deepEqual(json.sources, [], 'internal source filenames should not be returned')
    console.log('PASS api: valid answer without internal source filenames')
  }

  const empty = await POST(mockRequest({}))
  assert.equal(empty.status, 400, 'missing question should return 400')
  const emptyJson = await empty.json()
  assert.ok(emptyJson.errorCode, '400 response should include errorCode')

  const bad = await POST(mockRequest(null, '127.0.0.1'))
  assert.equal(bad.status, 400, 'null body should return 400')

  console.log('All API tests passed')
}

const originalFetch = globalThis.fetch
const originalApiKey = process.env.GEMINI_API_KEY
run().catch((err) => {
  console.error(err)
  process.exitCode = 1
}).finally(() => {
  globalThis.fetch = originalFetch
  if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY
  else process.env.GEMINI_API_KEY = originalApiKey
})
