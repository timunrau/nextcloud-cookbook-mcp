import axios from 'axios';
import type { AxiosInstance } from 'axios';

interface NewRecipe {
  name: string;
  description?: string;
  url?: string;
  recipeCategory?: string;
  keywords?: string;
  recipeYield?: number;
  prepTime?: string;
  cookTime?: string;
  totalTime?: string;
  tool?: string[];
  recipeIngredient?: string[];
  recipeInstructions?: string[];
}

export class NextcloudCookbookClient {
  private readonly apiUrl: string;
  private readonly client: AxiosInstance;
  private readonly recipeWrites = new Map<number, Promise<unknown>>();

  constructor(baseUrl: string, username: string, password: string) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid Nextcloud base URL.');
    }

    this.apiUrl = url.href.replace(/\/+$/, '') + '/apps/cookbook/api/v1';
    this.client = axios.create({
      baseURL: this.apiUrl,
      auth: { username, password },
      headers: { Accept: 'application/json' },
      timeout: 10_000,
      maxRedirects: 0,
      responseType: 'json',
      transitional: { silentJSONParsing: false },
    });
  }

  async listRecipes(): Promise<unknown> {
    const response = await this.client.get('/recipes');
    return response.data;
  }

  async searchRecipes(query: string): Promise<unknown> {
    const response = await this.client.get(`/search/${encodeURIComponent(query)}`);
    return response.data;
  }

  async getRecipe(id: number): Promise<unknown> {
    const response = await this.client.get(`/recipes/${id}`);
    return response.data;
  }

  async createRecipe(recipe: NewRecipe): Promise<unknown> {
    const response = await this.client.post('/recipes', { ...recipe, '@type': 'Recipe' });
    return response.data;
  }

  updateRecipe(id: number, changes: Partial<NewRecipe>): Promise<unknown> {
    return this.writeRecipe(id, async () => {
      const existing = await this.getRecipe(id);
      if (!isRecipe(existing)) {
        throw new Error('Invalid recipe response from Nextcloud.');
      }
      // These fields are added by the GET endpoint for display.
      const { imageUrl, printImage, ...recipe } = existing;
      // Cookbook versions use the body ID to choose the recipe to update.
      const response = await this.client.put(`/recipes/${id}`, { ...recipe, ...changes, id });
      return response.data;
    });
  }

  deleteRecipe(id: number): Promise<string> {
    return this.writeRecipe(id, async () => {
      await this.client.delete(`/recipes/${id}`);
      return `Recipe ${id} deleted successfully.`;
    });
  }

  getRecipeImageUrl(id: number, size: 'full' | 'thumb' | 'thumb16' = 'full'): string {
    return `${this.apiUrl}/recipes/${id}/image?size=${size}`;
  }

  async importRecipe(url: string): Promise<unknown> {
    const response = await this.client.post('/import', { url });
    return response.data;
  }

  async listCategories(): Promise<unknown> {
    const response = await this.client.get('/categories');
    return response.data;
  }

  async listKeywords(): Promise<unknown> {
    const response = await this.client.get('/keywords');
    return response.data;
  }

  async getRecipesByKeyword(keyword: string): Promise<unknown> {
    const response = await this.client.get(`/tags/${encodeURIComponent(keyword)}`);
    return response.data;
  }

  // Serialize writes to the same recipe through this server's shared client.
  private async writeRecipe<T>(id: number, write: () => Promise<T>): Promise<T> {
    const previous = this.recipeWrites.get(id) ?? Promise.resolve();
    const pending = previous.then(write, write);
    this.recipeWrites.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.recipeWrites.get(id) === pending) this.recipeWrites.delete(id);
    }
  }
}

function isRecipe(value: unknown): value is Record<string, unknown> & { name: string } {
  return typeof value === 'object' && value !== null && 'name' in value
    && typeof value.name === 'string' && value.name.length > 0;
}
