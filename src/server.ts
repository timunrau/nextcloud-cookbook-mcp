import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isAxiosError } from 'axios';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { z } from 'zod';
import type { NextcloudCookbookClient } from './nextcloud-client.js';

const service = 'nextcloud-cookbook-mcp';
const shortText = z.string().trim().min(1).max(255);
const textList = z.array(z.string().trim().min(1).max(4_000)).max(100);
const positiveInteger = z.int().positive();
const pathText = shortText.regex(/^[^/\\\p{Cc}\p{Cs}]+$/u)
  .refine(value => value !== '.' && value !== '..');
const keywordText = shortText.regex(/^[^,\p{Cc}\p{Cs}]+$/u, 'Enter one keyword without commas.');
const internalDomain = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|corp|intranet|private|docker|svc|cluster|test|invalid|example|onion|arpa)$/;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const importUrl = z.string().trim().max(2_048).refine(value => {
  if (!/^https?:\/\//i.test(value) || /[\\\p{Cc}]/u.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  const host = url.hostname.replace(/\.$/, '');
  // WHATWG URL normalizes IP literals before the DNS-name check.
  return host.length <= 253 && dnsName.test(host) && !internalDomain.test(host);
}, 'Use an HTTP(S) URL with a public domain name and no credentials.').transform(value => new URL(value).href);

const createRecipeInput = z.strictObject({
  name: pathText.refine(name => name !== '0'),
  description: z.string().max(10_000).optional(),
  url: z.url({ protocol: /^https?$/ }).max(2_048).refine(value => {
    const url = URL.parse(value);
    return url !== null && !url.username && !url.password;
  }).describe('Source URL to store as recipe metadata').optional(),
  category: shortText.optional(),
  keywords: z.array(keywordText).max(100).optional(),
  recipeYield: positiveInteger.describe('Number of servings').optional(),
  prepTime: z.iso.duration().optional(),
  cookTime: z.iso.duration().optional(),
  totalTime: z.iso.duration().optional(),
  tools: textList.optional(),
  recipeIngredient: textList.optional(),
  recipeInstructions: textList.optional(),
});

const updateRecipeInput = createRecipeInput.partial().extend({ id: positiveInteger })
  .refine(({ id, ...changes }) => Object.values(changes).some(value => value !== undefined),
    'Provide at least one recipe field to update.');

function apiRecipeFields({ category, keywords, tools, ...recipe }: Partial<z.infer<typeof createRecipeInput>>) {
  return {
    ...recipe,
    ...(category === undefined ? {} : { recipeCategory: category }),
    ...(keywords === undefined ? {} : { keywords: keywords.join(',') }),
    ...(tools === undefined ? {} : { tool: tools }),
  };
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function cookbookResult(
  operation: 'read' | 'get' | 'create' | 'update' | 'delete' | 'import',
  request: () => Promise<unknown>,
): Promise<CallToolResult> {
  try {
    const result = await request();
    const text = operation === 'delete' ? String(result) : JSON.stringify(result, null, 2);
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    if (isAxiosError(error)) {
      const status = error.response?.status;
      if (status === 401 || status === 403) {
        return toolError('Nextcloud denied access. Check the configured credentials and Cookbook permissions.');
      }
      if (status === 404 && ['get', 'update', 'delete'].includes(operation)) {
        return toolError('Recipe not found.');
      }
      if (status === 409 && ['create', 'update', 'import'].includes(operation)) {
        return toolError('A recipe with that name already exists.');
      }
      if (status === 400 || status === 422) {
        if (operation === 'import') {
          return toolError('Nextcloud could not import the URL. Check that the page is reachable and contains schema.org recipe metadata.');
        }
        if (operation === 'create' || operation === 'update') {
          return toolError('Nextcloud rejected the recipe data.');
        }
        if (operation === 'delete') {
          return toolError('Nextcloud rejected the deletion. Check that the recipe still exists and can be deleted.');
        }
      }
    }
    if (operation === 'read' || operation === 'get') {
      return toolError('The Nextcloud Cookbook request failed.');
    }
    const action = { create: 'creation', update: 'the update', delete: 'deletion', import: 'the import' }[operation];
    return toolError(`Nextcloud did not confirm ${action}. Check the cookbook before retrying.`);
  }
}

function createMcpServer(client: NextcloudCookbookClient): McpServer {
  const server = new McpServer({ name: service, version: '1.0.0' });

  server.registerTool('list_recipes', {
    description: 'List recipe summaries in the cookbook.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, () => cookbookResult('read', () => client.listRecipes()));

  server.registerTool('search_recipes', {
    description: 'Search recipes by keyword, tag, or category.',
    inputSchema: z.strictObject({ query: pathText }),
    annotations: { readOnlyHint: true },
  }, ({ query }) => cookbookResult('read', () => client.searchRecipes(query)));

  server.registerTool('get_recipe', {
    description: 'Get a recipe by its positive integer ID.',
    inputSchema: z.strictObject({ id: positiveInteger }),
    annotations: { readOnlyHint: true },
  }, ({ id }) => cookbookResult('get', () => client.getRecipe(id)));

  server.registerTool('create_recipe', {
    description: 'Create a new recipe from supplied recipe fields.',
    inputSchema: createRecipeInput,
    annotations: { destructiveHint: false },
  }, ({ name, ...recipe }) => cookbookResult('create', () => client.createRecipe({
    ...apiRecipeFields(recipe), name,
  })));

  server.registerTool('update_recipe', {
    description: 'Update supplied fields of an existing recipe and return its ID.',
    inputSchema: updateRecipeInput,
    annotations: { destructiveHint: true },
  }, ({ id, ...changes }) => cookbookResult('update', () => client.updateRecipe(id, apiRecipeFields(changes))));

  server.registerTool('delete_recipe', {
    description: 'Delete a recipe by its positive integer ID.',
    inputSchema: z.strictObject({ id: positiveInteger }),
    annotations: { destructiveHint: true },
  }, ({ id }) => cookbookResult('delete', () => client.deleteRecipe(id)));

  server.registerTool('get_recipe_image_url', {
    description: 'Build the Nextcloud URL for a recipe image. Fetching it requires Nextcloud authentication.',
    inputSchema: z.strictObject({ id: positiveInteger, size: z.enum(['full', 'thumb', 'thumb16']).default('full') }),
    annotations: { readOnlyHint: true },
  }, ({ id, size }) => ({ content: [{ type: 'text', text: client.getRecipeImageUrl(id, size) }] }));

  server.registerTool('import_recipe', {
    description: 'Ask Nextcloud to fetch a public recipe page and save a recipe from its schema.org metadata.',
    inputSchema: z.strictObject({ url: importUrl }),
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ url }) => cookbookResult('import', () => client.importRecipe(url)));

  server.registerTool('list_categories', {
    description: 'List recipe categories with recipe counts.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, () => cookbookResult('read', () => client.listCategories()));

  server.registerTool('list_keywords', {
    description: 'List recipe keywords with recipe counts.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, () => cookbookResult('read', () => client.listKeywords()));

  server.registerTool('get_recipes_by_keyword', {
    description: 'List recipes tagged with a single keyword.',
    inputSchema: z.strictObject({ keyword: pathText.and(keywordText) }),
    annotations: { readOnlyHint: true },
  }, ({ keyword }) => cookbookResult('read', () => client.getRecipesByKeyword(keyword)));

  return server;
}

export function createApp(client: NextcloudCookbookClient) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service });
  });

  app.all('/mcp', (req, res, next) => {
    if (req.headers.origin !== undefined) {
      res.sendStatus(403);
      return;
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST').status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      });
      return;
    }
    next();
  });

  app.post('/mcp', express.json({ limit: '128kb' }), async (req, res, next) => {
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.once('close', () => {
      void server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      next(error);
    }
  });

  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = [400, 413, 415].includes(error?.status) ? error.status : 500;
    const message = status === 500 ? 'Internal server error.' : 'Invalid request body.';
    res.status(status).json({
      jsonrpc: '2.0',
      error: { code: status === 400 ? -32700 : status === 500 ? -32603 : -32000, message },
      id: null,
    });
  };
  app.use(handleError);

  return app;
}
