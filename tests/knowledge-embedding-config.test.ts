import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

test('knowledge embedding model and dimensions are configurable without changing other vector features', () => {
  for (const model of ['text-embedding-3-small', 'openai/text-embedding-3-large', 'custom-embedding']) {
    const script = `
      const { HELP_EMBEDDING_MODEL, HELP_CANONICAL_EMBEDDING_MODEL, HELP_EMBEDDING_DIMENSIONS, HELP_INDEX_VERSION, canonicalEmbeddingModel, embedHelpTexts } = await import('./server/lib/help-search/embedding.ts');
      let payload;
      globalThis.fetch = async (_url, input) => { payload=JSON.parse(input.body);return new Response(JSON.stringify({data:[{index:0,embedding:[1,0,0]}]}),{status:200}) };
      const vectors=await embedHelpTexts(['question']);
      console.log(JSON.stringify({model:HELP_EMBEDDING_MODEL, canonical:HELP_CANONICAL_EMBEDDING_MODEL, same:canonicalEmbeddingModel('openai/text-embedding-3-large')==='text-embedding-3-large', dimensions:HELP_EMBEDDING_DIMENSIONS, version:HELP_INDEX_VERSION, payload, vectors}));
    `
    const result = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, KNOWLEDGE_EMBEDDING_MODEL: model, KNOWLEDGE_EMBEDDING_DIMENSIONS: '3', OPENAI_API_KEY: 'fixture' },
    }))
    const canonical = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
    assert.equal(result.model, model); assert.equal(result.canonical, canonical); assert.equal(result.same, true); assert.equal(result.dimensions, 3)
    assert.match(result.version, /dim-3$/)
    assert.deepEqual(result.vectors, [[1, 0, 0]])
    assert.equal(result.payload.model, model)
    assert.equal(result.payload.dimensions, canonical.startsWith('text-embedding-3-') ? 3 : undefined)
  }
})
