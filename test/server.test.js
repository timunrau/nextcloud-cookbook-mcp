import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { before, beforeEach, after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { NextcloudCookbookClient } from '../dist/nextcloud-client.js';
import { createApp } from '../dist/server.js';

const cookbook = '/nextcloud/apps/cookbook/api/v1';
const requests = [];
const secretMarker = 'test-only-password';
const authorization = 'Basic ' + Buffer.from('test-user:' + secretMarker).toString('base64');
const recipeSummary = { recipe_id: 42, name: 'Soup' };
const storedRecipe = {
  '@type': 'Recipe', id: '42', name: 'Soup', description: 'Original description',
  recipeCategory: 'Lunch', keywords: 'soup,quick', tool: ['pot'],
  image: 'https://recipes.example.com/soup.jpg',
  imageUrl: '/apps/cookbook/webapp/recipes/42/image', printImage: true,
  nutrition: { calories: '200 kcal' }, recipeIngredient: ['stock'],
};
const importUrl = 'https://recipes.example.com/soup?lang=en';
let recipe;
let upstream;
let httpServer;
let baseUrl;
let upstreamUrl;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

before(async () => {
  upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = body ? JSON.parse(body) : undefined;
    requests.push({ method: req.method, path: req.url, body: input });

    res.setHeader('Content-Type', 'application/json');
    const send = (data, status = 200) => res.writeHead(status).end(JSON.stringify(data));
    const fail = status => send({ error: secretMarker }, status);
    const route = `${req.method} ${req.url.slice(cookbook.length)}`;
    if (req.headers.authorization !== authorization) {
      return fail(401);
    }
    const recipeStatus = { Duplicate: 409, Rejected: 422, Unconfirmed: 500 };
    switch (route) {
      case 'GET /recipes':
      case 'GET /search/soup%20%26%20salad':
      case 'GET /tags/s%C3%B6up%20%26%20salad':
        return send([recipeSummary]);
      case 'GET /recipes/42':
        return recipe ? send(recipe) : fail(404);
      case 'GET /recipes/401':
        return fail(401);
      case 'GET /recipes/301':
        return res.writeHead(301, { Location: cookbook + '/recipes/42' }).end();
      case 'POST /recipes':
        return recipeStatus[input.name] ? fail(recipeStatus[input.name]) : send(43);
      case 'PUT /recipes/42':
        if (recipeStatus[input.name]) return fail(recipeStatus[input.name]);
        if (input.id !== 42 || !input.name) return fail(422);
        recipe = input;
        return send(42);
      case 'DELETE /recipes/42':
        recipe = null;
        return send('Recipe 42 deleted successfully');
      case 'DELETE /recipes/43':
        return res.writeHead(204).end();
      case 'DELETE /recipes/98':
        return fail(400);
      case 'DELETE /recipes/99':
        return fail(404);
      case 'POST /import':
        if (input.url.endsWith('/duplicate')) return fail(409);
        if (input.url.endsWith('/unavailable')) return fail(500);
        return input.url === importUrl ? send({ id: 44, name: 'Imported Soup' }) : fail(400);
      case 'GET /categories':
        return send([{ name: 'Lunch', recipe_count: 1 }]);
      case 'GET /keywords':
        return send([{ name: 'söup & salad', recipe_count: 1 }]);
      case 'GET /tags/missing':
        return send([]);
      default:
        return fail(404);
    }
  });

  upstreamUrl = new URL('/nextcloud/', await listen(upstream));
  const cookbookClient = new NextcloudCookbookClient(upstreamUrl.href, 'test-user', secretMarker);
  httpServer = createServer(createApp(cookbookClient));
  baseUrl = await listen(httpServer);
});

beforeEach(() => {
  requests.length = 0;
  recipe = structuredClone(storedRecipe);
});

after(async () => {
  await Promise.all([httpServer, upstream].filter(Boolean).map(server =>
    new Promise(resolve => server.close(resolve))
  ));
});

async function connect(t) {
  const client = new Client({ name: 'cookbook-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl));
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  return client;
}

function call(client, name, args) {
  return client.callTool({ name, arguments: args });
}

function jsonResult(result) {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
}

test('official SDK initializes statelessly and lists all eleven tools', async t => {
  const client = await connect(t);
  assert.equal(client.getServerVersion().name, 'nextcloud-cookbook-mcp');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'create_recipe', 'delete_recipe', 'get_recipe', 'get_recipe_image_url',
    'get_recipes_by_keyword', 'import_recipe', 'list_categories', 'list_keywords',
    'list_recipes', 'search_recipes', 'update_recipe',
  ]);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  const tool = name => tools.find(tool => tool.name === name);
  assert.deepEqual(tool('create_recipe').inputSchema.required, ['name']);
  assert.deepEqual(tool('update_recipe').inputSchema.required, ['id']);
  assert.equal(tool('delete_recipe').annotations.destructiveHint, true);
  assert.equal(tool('import_recipe').annotations.openWorldHint, true);
  await client.ping();
  const second = await connect(t);
  assert.deepEqual(await second.listTools(), { tools });
});

test('health, unsupported HTTP methods, browser origins, and malformed JSON', async () => {
  const health = await fetch(new URL('/health', baseUrl));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', service: 'nextcloud-cookbook-mcp' });
  const endpoint = new URL('/mcp', baseUrl);
  for (const method of ['GET', 'HEAD', 'DELETE', 'OPTIONS']) {
    const response = await fetch(endpoint, { method, headers: { Accept: 'text/event-stream' } });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    await response.text();
  }
  const origin = await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://browser.invalid' } });
  assert.equal(origin.status, 403);
  assert.equal(origin.headers.get('access-control-allow-origin'), null);
  await origin.text();

  const invalid = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"password":"test-only-password"',
  });
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(await invalid.text(), /test-only-password/);
});

test('Streamable HTTP enforces Accept and acknowledges notifications without a session', async () => {
  const endpoint = new URL('/mcp', baseUrl);
  const body = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const headers = { 'Content-Type': 'application/json' };
  const unacceptable = await fetch(endpoint, { method: 'POST', headers, body });
  assert.equal(unacceptable.status, 406);
  assert.equal((await unacceptable.json()).jsonrpc, '2.0');

  const accepted = await fetch(endpoint, {
    method: 'POST', headers: { ...headers, Accept: 'application/json, text/event-stream' }, body,
  });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get('mcp-session-id'), null);
  assert.equal(await accepted.text(), '');
  assert.deepEqual(requests, []);
});

test('lists, searches, fetches, and creates through the public Cookbook API', async t => {
  const client = await connect(t);
  assert.deepEqual(jsonResult(await call(client, 'list_recipes')), [{ recipe_id: 42, name: 'Soup' }]);
  assert.deepEqual(jsonResult(await call(client, 'search_recipes', { query: 'soup & salad' })), [
    { recipe_id: 42, name: 'Soup' },
  ]);
  assert.deepEqual(jsonResult(await call(client, 'get_recipe', { id: 42 })), storedRecipe);
  assert.equal(jsonResult(await call(client, 'create_recipe', {
    name: ' Salad ', category: 'Lunch', keywords: ['quick', 'fresh'],
    tools: ['bowl'], recipeYield: 2, prepTime: 'PT10M',
    url: 'https://example.invalid/recipe',
    recipeIngredient: ['lettuce'], recipeInstructions: ['Toss'],
  })), 43);
  assert.deepEqual(requests.splice(0), [
    { method: 'GET', path: cookbook + '/recipes', body: undefined },
    { method: 'GET', path: cookbook + '/search/soup%20%26%20salad', body: undefined },
    { method: 'GET', path: cookbook + '/recipes/42', body: undefined },
    { method: 'POST', path: cookbook + '/recipes', body: {
      '@type': 'Recipe', name: 'Salad', recipeCategory: 'Lunch', keywords: 'quick,fresh',
      tool: ['bowl'], recipeYield: 2, prepTime: 'PT10M', url: 'https://example.invalid/recipe',
      recipeIngredient: ['lettuce'], recipeInstructions: ['Toss'],
    } },
  ]);
});

test('updates supplied fields and preserves stored fields in the PUT body', async t => {
  const client = await connect(t);
  assert.equal(jsonResult(await call(client, 'update_recipe', {
    id: 42, name: ' Soup for Two ', category: 'Dinner', keywords: [], tools: ['ladle'], recipeYield: 2,
  })), 42);
  const { imageUrl, printImage, ...stored } = storedRecipe;
  assert.deepEqual(requests, [
    { method: 'GET', path: cookbook + '/recipes/42', body: undefined },
    { method: 'PUT', path: cookbook + '/recipes/42', body: {
      ...stored, id: 42, name: 'Soup for Two', recipeCategory: 'Dinner', keywords: '', tool: ['ladle'], recipeYield: 2,
    } },
  ]);
});

test('concurrent updates of the same recipe preserve both changes', async t => {
  const first = await connect(t);
  const second = await connect(t);
  const results = await Promise.all([
    call(first, 'update_recipe', { id: 42, description: 'New description' }),
    call(second, 'update_recipe', { id: 42, keywords: ['new'] }),
  ]);
  assert.deepEqual(results.map(jsonResult), [42, 42]);
  assert.deepEqual(requests.map(request => request.method), ['GET', 'PUT', 'GET', 'PUT']);
  assert.equal(recipe.description, 'New description');
  assert.equal(recipe.keywords, 'new');
});

test('deletes through Cookbook and accepts a successful empty response', async t => {
  const client = await connect(t);
  for (const id of [42, 43]) {
    const result = await call(client, 'delete_recipe', { id });
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0].text, `Recipe ${id} deleted successfully.`);
  }
  assert.equal(recipe, null);
  assert.deepEqual(requests, [42, 43].map(id => ({
    method: 'DELETE', path: cookbook + `/recipes/${id}`, body: undefined,
  })));
});

test('builds image URLs with all supported sizes and without credentials', async t => {
  const client = await connect(t);
  for (const size of [undefined, 'full', 'thumb', 'thumb16']) {
    const result = await call(client, 'get_recipe_image_url', { id: 42, size });
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0].text, `${upstreamUrl.origin}${cookbook}/recipes/42/image?size=${size ?? 'full'}`);
  }
  assert.deepEqual(requests, []);
});

test('imports a recipe by forwarding only the validated URL to Nextcloud', async t => {
  const client = await connect(t);
  assert.deepEqual(jsonResult(await call(client, 'import_recipe', {
    url: ' https://RECIPES.example.com/soup?lang=en ',
  })), { id: 44, name: 'Imported Soup' });
  assert.deepEqual(requests, [{ method: 'POST', path: cookbook + '/import', body: { url: importUrl } }]);
});

test('rejects non-web import URLs and obvious local targets before contacting Nextcloud', async t => {
  const client = await connect(t);
  for (const url of [
    'file:///tmp/recipe', 'ftp://recipes.example.com/recipe', 'gopher://recipes.example.com/recipe',
    '//recipes.example.com/recipe', 'https:recipes.example.com/recipe',
    'https://user:test-only-password@recipes.example.com/recipe', 'http://localhost./recipe',
    'http://public.localhost/recipe', 'http://cookbook/recipe', 'http://recipes.local/recipe',
    'http://recipes.corp/recipe', 'http://metadata.google.internal/recipe',
    'http://service.namespace.svc.cluster.local/recipe', 'http://127.0.0.1/recipe',
    'http://0x7f000001/recipe', 'http://2130706433/recipe', 'http://169.254.169.254/recipe',
    'http://192.168.1.2/recipe', 'http://[::1]/recipe', 'http://[::ffff:127.0.0.1]/recipe',
    'http://[fd00::123]/recipe', 'https://8.8.8.8/recipe', 'http://recipes.example.com\\localhost',
    'http://%6cocalhost/recipe', 'http://local\nhost/recipe',
  ]) {
    const result = await call(client, 'import_recipe', { url });
    assert.equal(result.isError, true, url);
    assert.match(result.content[0].text, /public domain name/i);
    assert.doesNotMatch(JSON.stringify(result), /test-only-password/);
  }
  assert.deepEqual(requests, []);
});

test('lists categories and keywords and filters recipes by one encoded keyword', async t => {
  const client = await connect(t);
  assert.deepEqual(jsonResult(await call(client, 'list_categories')), [{ name: 'Lunch', recipe_count: 1 }]);
  assert.deepEqual(jsonResult(await call(client, 'list_keywords')), [{ name: 'söup & salad', recipe_count: 1 }]);
  assert.deepEqual(jsonResult(await call(client, 'get_recipes_by_keyword', { keyword: ' söup & salad ' })), [recipeSummary]);
  assert.deepEqual(jsonResult(await call(client, 'get_recipes_by_keyword', { keyword: 'missing' })), []);
  assert.deepEqual(requests, ['/categories', '/keywords', '/tags/s%C3%B6up%20%26%20salad', '/tags/missing'].map(path => ({
    method: 'GET', path: cookbook + path, body: undefined,
  })));
});

test('SDK rejects invalid inputs before contacting Nextcloud', async t => {
  const client = await connect(t);
  for (const name of ['get_recipe', 'update_recipe', 'delete_recipe', 'get_recipe_image_url']) {
    for (const id of [undefined, '42', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '../recipes']) {
      const args = name === 'update_recipe' ? { id, name: 'Soup' } : { id };
      assert.equal((await call(client, name, args)).isError, true, name);
    }
  }
  for (const [name, args] of [
    ['list_recipes', { limit: 1 }], ['list_categories', { query: 'Dinner' }], ['list_keywords', { page: 1 }],
    ['search_recipes', { query: '..' }], ['search_recipes', { query: 12 }],
    ['update_recipe', { id: 42 }], ['update_recipe', { id: 42, tools: [1] }],
    ['update_recipe', { id: 42, image: 'https://example.invalid/image.png' }],
    ['update_recipe', { id: 42, name: null }], ['delete_recipe', { id: 42, force: true }],
    ['get_recipe_image_url', { id: 42, size: 'small' }],
    ['get_recipes_by_keyword', { keyword: 'a,b' }], ['get_recipes_by_keyword', { keyword: '   ' }],
    ['import_recipe', {}], ['import_recipe', { url: importUrl, extra: true }],
  ]) {
    assert.equal((await call(client, name, args)).isError, true, name);
  }
  for (const args of [
    {}, { name: '   ' }, { name: '../recipe' }, { name: 'Soup', id: 42 },
    { name: 'Soup', image: 'https://example.invalid/image.png' },
    { name: 'Soup', recipeYield: 0 }, { name: 'Soup', cookTime: '10 minutes' },
    { name: 'Soup', recipeIngredient: [1] }, { name: 'Soup', url: 'file:///etc/example' },
    { name: 'Soup', url: 'not a URL' },
    { name: 'Soup', url: 'https://test-user:test-only-password@example.invalid' },
  ]) {
    const result = await call(client, 'create_recipe', args);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /test-only-password/);
  }
  assert.deepEqual(requests, []);
});

test('upstream failures are sanitized and redirects are blocked', async t => {
  const client = await connect(t);
  for (const [name, args, expected] of [
    ['get_recipe', { id: 99 }, /not found/i],
    ['get_recipe', { id: 401 }, /denied access/i],
    ['get_recipe', { id: 301 }, /request failed/i],
    ['create_recipe', { name: 'Duplicate' }, /already exists/i],
    ['create_recipe', { name: 'Rejected' }, /rejected/i],
    ['create_recipe', { name: 'Unconfirmed' }, /before retrying/i],
    ['update_recipe', { id: 99, name: 'New' }, /not found/i],
    ['update_recipe', { id: 42, name: 'Duplicate' }, /already exists/i],
    ['update_recipe', { id: 42, name: 'Rejected' }, /rejected/i],
    ['update_recipe', { id: 42, name: 'Unconfirmed' }, /before retrying/i],
    ['delete_recipe', { id: 98 }, /rejected/i],
    ['delete_recipe', { id: 99 }, /not found/i],
    ['import_recipe', { url: 'https://recipes.example.com/duplicate' }, /already exists/i],
    ['import_recipe', { url: 'https://recipes.example.com/no-recipe' }, /recipe metadata/i],
    ['import_recipe', { url: 'https://recipes.example.com/unavailable' }, /before retrying/i],
  ]) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
    assert.doesNotMatch(JSON.stringify(result), /test-only-password/);
  }
  assert.equal(requests.length, 18);
  assert.deepEqual(requests.filter(({ path }) => path.endsWith('/recipes/99')).map(r => r.method), ['GET', 'GET', 'DELETE']);
});

test('startup errors do not log environment values', () => {
  const { status, stderr } = spawnSync(process.execPath, ['dist/index.js'], {
    encoding: 'utf8',
    env: {
      NEXTCLOUD_URL: 'https://test-user:test-only-password@example.invalid',
      NEXTCLOUD_USERNAME: 'test-user',
      NEXTCLOUD_PASSWORD: secretMarker,
    },
  });
  assert.equal(status, 1);
  assert.match(stderr, /NEXTCLOUD_URL must be/);
  assert.doesNotMatch(stderr, /test-user|test-only-password|example\.invalid/);
});
