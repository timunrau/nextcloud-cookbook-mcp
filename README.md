# Nextcloud Cookbook MCP Server

This server uses the official MCP TypeScript SDK in stateless Streamable HTTP mode. The MCP endpoint is `POST /mcp` on container port 3000. `GET /health` checks whether the process is serving HTTP.

## Private Docker setup

1. Ensure the existing private Docker network `hermes_default` is present. The compose service joins this network with no published host port. It is shared with the trusted Hermes and Nextcloud MCP containers.
2. Inject `NEXTCLOUD_URL`, `NEXTCLOUD_USERNAME`, and `NEXTCLOUD_APP_PASSWORD` into Compose. On this host, pass the existing Unrau OS environment file with `docker compose --env-file /home/tu/docker/unrau-os/.env up -d --build`; Compose forwards only those three configured values to the Cookbook service and maps `NEXTCLOUD_APP_PASSWORD` to `NEXTCLOUD_PASSWORD` inside it. Do not print or copy the secret into this repo.
3. Keep the service off published host ports and reverse-proxy routes. The MCP endpoint has no separate login, rejects requests with an `Origin` header, and sends no CORS headers. Any container on `hermes_default` that can reach it can act as the configured Nextcloud user, including editing and deleting recipes.
4. Configure Hermes to use `http://nextcloud-cookbook-mcp:3000/mcp` on the shared network, then verify tool discovery and an authorized read-only call.

```yaml
mcp_servers:
  cookbook:
    url: "http://nextcloud-cookbook-mcp:3000/mcp"
```

## Tools

| Tool | Behavior |
| --- | --- |
| `list_recipes` | Lists recipe summaries. |
| `search_recipes` | Searches by keyword, tag, or category. |
| `get_recipe` | Fetches a recipe by positive integer ID. |
| `create_recipe` | Creates a recipe from supplied fields and returns its new ID. Requires `name`. |
| `update_recipe` | Updates the supplied fields and returns the recipe ID. Requires `id` and at least one recipe field. |
| `delete_recipe` | Deletes a recipe by `id` and returns a confirmation. |
| `get_recipe_image_url` | Builds a credential-free image URL by `id` with `size` set to `full` (default), `thumb`, or `thumb16`. Opening the URL requires access to Nextcloud and authentication. |
| `import_recipe` | Asks Nextcloud to fetch a recipe page by `url` and returns the imported recipe. The page must provide schema.org recipe metadata. |
| `list_categories` | Lists recipe categories with recipe counts. |
| `list_keywords` | Lists recipe keywords with recipe counts. |
| `get_recipes_by_keyword` | Lists recipe summaries tagged with one `keyword`. |

Create and update accept `name`, `description`, `url`, `category`, `keywords`, `recipeYield`, `prepTime`, `cookTime`, `totalTime`, `tools`, `recipeIngredient`, and `recipeInstructions`. `recipeYield` is a positive integer. Time fields are ISO 8601 durations such as `PT30M`. Keywords, tools, ingredients, and instructions are arrays of strings. An empty array clears the corresponding list on update. The optional `url` is stored as source metadata.

Updates fetch the current recipe, apply the supplied fields, and submit the result to Cookbook. This server serializes updates and deletions for the same ID. Edits made concurrently through Nextcloud or another MCP server can still race with an update. [Nextcloud Cookbook API](https://nextcloud.github.io/cookbook/dev/api/trunk/index.html)

### URL import

Import accepts HTTP(S) URLs with a public-looking DNS hostname. It rejects URL credentials, IP literals (including public IPs), single-label hostnames, and common local or reserved suffixes such as `.localhost`, `.local`, and `.internal`. This also excludes recipes hosted on a local network under those names.

Nextcloud fetches the page and may fetch its recipe image. The MCP check examines the submitted hostname without resolving DNS or following redirects. A public-looking hostname can resolve to a private address or redirect there. Use trusted recipe URLs and keep Nextcloud's outbound protections enabled for DNS resolution, redirects, and image fetches. The recipe website can see the request from Nextcloud. [Nextcloud Cookbook import documentation](https://nextcloud.github.io/cookbook/user/)

## Development

Use Node.js 22.12 or newer. Tests use the official Streamable HTTP client against the server and a local mock Nextcloud Cookbook API.

```sh
npm ci
npm test
npm run build
```

## Attribution and license

Based on the community [code-massel/nextcloud-cookbook-mcp](https://github.com/code-massel/nextcloud-cookbook-mcp) project. Distributed under the [MIT License](LICENSE).
