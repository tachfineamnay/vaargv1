import { z } from 'zod';
import { request } from 'node:https';
import { BlockList } from 'node:net';
import { normalizeWooCommerceWebsite, publicAddress } from './woocommerce.js';

/**
 * WordPress REST API connector (verified against developer.wordpress.org REST API docs).
 * Provides authenticated access to content, media, and site settings.
 * Reuses WooCommerce security infrastructure (DNS pinning, IP blocklist).
 */

const wpBlocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) wpBlocked.addSubnet(network, prefix, 'ipv4');

export interface WordPressCredentials {
  website: string;  // e.g., https://example.com
  username: string;
  password: string;  // Application password
}

export interface WordPressPost {
  id: number;
  date: string;
  date_gmt: string;
  guid: { rendered: string };
  modified: string;
  modified_gmt: string;
  slug: string;
  status: string;
  type: string;
  link: string;
  title: { rendered: string };
  content: { rendered: string; protected: boolean };
  excerpt: { rendered: string; protected: boolean };
  author: number;
  featured_media: number;
  comment_status: string;
  ping_status: string;
  sticky: boolean;
  template: string;
  format: string;
  meta: Record<string, unknown>;
  categories: number[];
  tags: number[];
  _links: Record<string, unknown>;
}

export interface WordPressPage {
  id: number;
  date: string;
  date_gmt: string;
  guid: { rendered: string };
  modified: string;
  modified_gmt: string;
  slug: string;
  status: string;
  type: string;
  link: string;
  title: { rendered: string };
  content: { rendered: string; protected: boolean };
  excerpt: { rendered: string; protected: boolean };
  author: number;
  featured_media: number;
  parent: number;
  menu_order: number;
  comment_status: string;
  ping_status: string;
  template: string;
  meta: Record<string, unknown>;
  _links: Record<string, unknown>;
}

export interface WordPressMedia {
  id: number;
  date: string;
  date_gmt: string;
  guid: { rendered: string };
  modified: string;
  modified_gmt: string;
  slug: string;
  status: string;
  type: string;
  link: string;
  title: { rendered: string };
  author: number;
  comment_status: string;
  ping_status: string;
  template: string;
  meta: Record<string, unknown>;
  description: { rendered: string };
  caption: { rendered: string };
  alt_text: string;
  media_type: string;
  mime_type: string;
  media_details: {
    width: number;
    height: number;
    file: string;
    sizes: Record<string, unknown>;
    image_meta: Record<string, unknown>;
  };
  source_url: string;
  _links: Record<string, unknown>;
}

export interface WordPressSiteInfo {
  name: string;
  description: string;
  url: string;
  home: string;
  gmt_offset: number;
  timezone_string: string;
  namespaces: string[];
  authentication: string[];
  routes: Record<string, unknown>;
}

export interface WordPressCategory {
  id: number;
  count: number;
  description: string;
  link: string;
  name: string;
  slug: string;
  taxonomy: string;
  parent: number;
  meta: Record<string, unknown>;
  _links: Record<string, unknown>;
}

export interface WordPressTag {
  id: number;
  count: number;
  description: string;
  link: string;
  name: string;
  slug: string;
  taxonomy: string;
  meta: Record<string, unknown>;
  _links: Record<string, unknown>;
}

export interface WordPressCredentialsConfig {
  website: string;
  usernameEnv: string;
  passwordEnv: string;
}

export interface WordPressReadPort {
  getSiteInfo(): Promise<WordPressSiteInfo>;
  listPosts(perPage?: number, page?: number, search?: string): Promise<WordPressPost[]>;
  getPost(id: number): Promise<WordPressPost | null>;
  listPages(perPage?: number, page?: number, search?: string): Promise<WordPressPage[]>;
  getPage(id: number): Promise<WordPressPage | null>;
  listMedia(perPage?: number, page?: number, search?: string): Promise<WordPressMedia[]>;
  getMedia(id: number): Promise<WordPressMedia | null>;
  listCategories(perPage?: number, page?: number, search?: string): Promise<WordPressCategory[]>;
  listTags(perPage?: number, page?: number, search?: string): Promise<WordPressTag[]>;
}

async function wpRequest<T>(credentials: WordPressCredentials, path: string, signal?: AbortSignal): Promise<T> {
  const website = normalizeWooCommerceWebsite(credentials.website);
  const auth = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64');
  const url = new URL(website + path);
  const address = await publicAddress(url.hostname);
  if (signal?.aborted) throw new Error('CANCELLED');
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', agent: false, family: 4, signal,
      headers: { accept: 'application/json', authorization: `Basic ${auth}` },
      lookup: (_h, _o, cb) => cb(null, address, 4),
    }, res => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) { res.resume(); reject(new Error(status === 401 || status === 403 ? 'WORDPRESS_FORBIDDEN' : 'WORDPRESS_REQUEST_FAILED')); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 4000000) { res.destroy(new Error('RESPONSE_TOO_LARGE')); return; } chunks.push(chunk); });
      res.on('error', () => reject(new Error('WORDPRESS_REQUEST_FAILED')));
      res.on('end', () => {
        try {
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(data as T);
        } catch { reject(new Error('WORDPRESS_INVALID_RESPONSE')); }
      });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on('error', () => reject(new Error('WORDPRESS_REQUEST_FAILED')));
    req.end();
  });
}

function parseWordPressSiteInfo(raw: unknown): WordPressSiteInfo {
  const schema = z.object({
    name: z.string(),
    description: z.string(),
    url: z.string().url(),
    home: z.string().url(),
    gmt_offset: z.number(),
    timezone_string: z.string(),
    namespaces: z.array(z.string()),
    authentication: z.array(z.string()),
    routes: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

function parseWordPressPost(raw: unknown): WordPressPost {
  const schema = z.object({
    id: z.number().int().positive(),
    date: z.string(),
    date_gmt: z.string(),
    guid: z.object({ rendered: z.string().url() }),
    modified: z.string(),
    modified_gmt: z.string(),
    slug: z.string(),
    status: z.string(),
    type: z.string(),
    link: z.string().url(),
    title: z.object({ rendered: z.string() }),
    content: z.object({ rendered: z.string(), protected: z.boolean() }),
    excerpt: z.object({ rendered: z.string(), protected: z.boolean() }),
    author: z.number().int(),
    featured_media: z.number().int(),
    comment_status: z.string(),
    ping_status: z.string(),
    sticky: z.boolean(),
    template: z.string(),
    format: z.string(),
    meta: z.record(z.string(), z.unknown()),
    categories: z.array(z.number().int()),
    tags: z.array(z.number().int()),
    _links: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

function parseWordPressPage(raw: unknown): WordPressPage {
  const schema = z.object({
    id: z.number().int().positive(),
    date: z.string(),
    date_gmt: z.string(),
    guid: z.object({ rendered: z.string().url() }),
    modified: z.string(),
    modified_gmt: z.string(),
    slug: z.string(),
    status: z.string(),
    type: z.string(),
    link: z.string().url(),
    title: z.object({ rendered: z.string() }),
    content: z.object({ rendered: z.string(), protected: z.boolean() }),
    excerpt: z.object({ rendered: z.string(), protected: z.boolean() }),
    author: z.number().int(),
    featured_media: z.number().int(),
    parent: z.number().int(),
    menu_order: z.number().int(),
    comment_status: z.string(),
    ping_status: z.string(),
    template: z.string(),
    meta: z.record(z.string(), z.unknown()),
    _links: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

function parseWordPressMedia(raw: unknown): WordPressMedia {
  const schema = z.object({
    id: z.number().int().positive(),
    date: z.string(),
    date_gmt: z.string(),
    guid: z.object({ rendered: z.string().url() }),
    modified: z.string(),
    modified_gmt: z.string(),
    slug: z.string(),
    status: z.string(),
    type: z.string(),
    link: z.string().url(),
    title: z.object({ rendered: z.string() }),
    author: z.number().int(),
    comment_status: z.string(),
    ping_status: z.string(),
    template: z.string(),
    meta: z.record(z.string(), z.unknown()),
    description: z.object({ rendered: z.string() }),
    caption: z.object({ rendered: z.string() }),
    alt_text: z.string(),
    media_type: z.string(),
    mime_type: z.string(),
    media_details: z.object({
      width: z.number().int(),
      height: z.number().int(),
      file: z.string(),
      sizes: z.record(z.string(), z.unknown()),
      image_meta: z.record(z.string(), z.unknown()),
    }),
    source_url: z.string().url(),
    _links: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

function parseWordPressCategory(raw: unknown): WordPressCategory {
  const schema = z.object({
    id: z.number().int().positive(),
    count: z.number().int(),
    description: z.string(),
    link: z.string().url(),
    name: z.string(),
    slug: z.string(),
    taxonomy: z.string(),
    parent: z.number().int(),
    meta: z.record(z.string(), z.unknown()),
    _links: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

function parseWordPressTag(raw: unknown): WordPressTag {
  const schema = z.object({
    id: z.number().int().positive(),
    count: z.number().int(),
    description: z.string(),
    link: z.string().url(),
    name: z.string(),
    slug: z.string(),
    taxonomy: z.string(),
    meta: z.record(z.string(), z.unknown()),
    _links: z.record(z.string(), z.unknown()),
  });
  return schema.parse(raw);
}

export function createWordPressReadPort(credentials: WordPressCredentials): WordPressReadPort {
  return {
    async getSiteInfo(): Promise<WordPressSiteInfo> {
      const raw = await wpRequest<unknown>(credentials, '/wp-json/wp/v2/');
      return parseWordPressSiteInfo(raw);
    },
    async listPosts(perPage = 20, page = 1, search?: string): Promise<WordPressPost[]> {
      let path = `/wp-json/wp/v2/posts?per_page=${perPage}&page=${page}`;
      if (search) path += `&search=${encodeURIComponent(search)}`;
      const raw = await wpRequest<unknown>(credentials, path);
      const arr = z.array(z.unknown()).safeParse(raw);
      if (!arr.success) return [];
      return arr.data.map(parseWordPressPost);
    },
    async getPost(id: number): Promise<WordPressPost | null> {
      try {
        const raw = await wpRequest<unknown>(credentials, `/wp-json/wp/v2/posts/${id}`);
        return parseWordPressPost(raw);
      } catch (e) {
        if (e instanceof Error && e.message.includes('404')) return null;
        throw e;
      }
    },
    async listPages(perPage = 20, page = 1, search?: string): Promise<WordPressPage[]> {
      let path = `/wp-json/wp/v2/pages?per_page=${perPage}&page=${page}`;
      if (search) path += `&search=${encodeURIComponent(search)}`;
      const raw = await wpRequest<unknown>(credentials, path);
      const arr = z.array(z.unknown()).safeParse(raw);
      if (!arr.success) return [];
      return arr.data.map(parseWordPressPage);
    },
    async getPage(id: number): Promise<WordPressPage | null> {
      try {
        const raw = await wpRequest<unknown>(credentials, `/wp-json/wp/v2/pages/${id}`);
        return parseWordPressPage(raw);
      } catch (e) {
        if (e instanceof Error && e.message.includes('404')) return null;
        throw e;
      }
    },
    async listMedia(perPage = 20, page = 1, search?: string): Promise<WordPressMedia[]> {
      let path = `/wp-json/wp/v2/media?per_page=${perPage}&page=${page}`;
      if (search) path += `&search=${encodeURIComponent(search)}`;
      const raw = await wpRequest<unknown>(credentials, path);
      const arr = z.array(z.unknown()).safeParse(raw);
      if (!arr.success) return [];
      return arr.data.map(parseWordPressMedia);
    },
    async getMedia(id: number): Promise<WordPressMedia | null> {
      try {
        const raw = await wpRequest<unknown>(credentials, `/wp-json/wp/v2/media/${id}`);
        return parseWordPressMedia(raw);
      } catch (e) {
        if (e instanceof Error && e.message.includes('404')) return null;
        throw e;
      }
    },
    async listCategories(perPage = 50, page = 1, search?: string): Promise<WordPressCategory[]> {
      let path = `/wp-json/wp/v2/categories?per_page=${perPage}&page=${page}`;
      if (search) path += `&search=${encodeURIComponent(search)}`;
      const raw = await wpRequest<unknown>(credentials, path);
      const arr = z.array(z.unknown()).safeParse(raw);
      if (!arr.success) return [];
      return arr.data.map(parseWordPressCategory);
    },
    async listTags(perPage = 50, page = 1, search?: string): Promise<WordPressTag[]> {
      let path = `/wp-json/wp/v2/tags?per_page=${perPage}&page=${page}`;
      if (search) path += `&search=${encodeURIComponent(search)}`;
      const raw = await wpRequest<unknown>(credentials, path);
      const arr = z.array(z.unknown()).safeParse(raw);
      if (!arr.success) return [];
      return arr.data.map(parseWordPressTag);
    },
  };
}


export interface WordPressCatalogConfig {
  country: string;
  language: string;
  currency: string;
}

export interface WordPressCatalogPort {
  posts(context: { country: string; language: string }, after: string | null, signal?: AbortSignal): Promise<{ items: WordPressPost[]; nextCursor: string | null }>;
  pages(context: { country: string; language: string }, after: string | null, signal?: AbortSignal): Promise<{ items: WordPressPage[]; nextCursor: string | null }>;
  media(context: { country: string; language: string }, after: string | null, signal?: AbortSignal): Promise<{ items: WordPressMedia[]; nextCursor: string | null }>;
  categories(context: { country: string; language: string }, after: string | null, signal?: AbortSignal): Promise<{ items: WordPressCategory[]; nextCursor: string | null }>;
  tags(context: { country: string; language: string }, after: string | null, signal?: AbortSignal): Promise<{ items: WordPressTag[]; nextCursor: string | null }>;
}


export interface WordPressCatalogConfig {
  country: string;
  language: string;
  currency: string;
}


export function createWordPressCatalog(credentials: WordPressCredentials, config: WordPressCatalogConfig) {
  const readPort = createWordPressReadPort(credentials);
  const toProduct = (post: WordPressPost) => ({
    id: `wp://post/${post.id}`,
    handle: post.slug,
    title: post.title.rendered,
    description: post.excerpt.rendered.replace(/<[^>]*>/g, ''),
    productType: 'post',
    vendor: '',
    tags: [],
    options: [],
    updatedAt: post.modified_gmt,
    publishedAt: post.date_gmt,
    availableForSale: post.status === 'publish',
    variants: { nodes: [{ id: `wp://post/${post.id}/variant`, title: 'Default', availableForSale: post.status === 'publish', price: { amount: '0', currencyCode: config.currency }, selectedOptions: [], sku: null, position: 0, currentlyNotInStock: false }], pageInfo: { hasNextPage: false, endCursor: null } },
    images: { nodes: post.featured_media ? [{ id: `wp://media/${post.featured_media}`, url: '', altText: post.title.rendered }] : [], pageInfo: { hasNextPage: false, endCursor: null } },
    media: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  });
  const toCollection = (category: WordPressCategory) => ({
    id: `wp://category/${category.id}`,
    handle: category.slug,
    title: category.name,
    description: category.description.replace(/<[^>]*>/g, ''),
    updatedAt: new Date().toISOString(),
    image: null,
    products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  });
  return {
    async products(_ctx: { country: string; language: string }, after: string | null, _signal?: AbortSignal) {
      const page = after ? parseInt(after, 10) : 1;
      const items = await readPort.listPosts(20, page);
      return { items: items.map(toProduct), nextCursor: items.length === 20 ? String(page + 1) : null };
    },
    async collections(_ctx: { country: string; language: string }, after: string | null, _signal?: AbortSignal) {
      const page = after ? parseInt(after, 10) : 1;
      const items = await readPort.listCategories(20, page);
      return { items: items.map(toCollection), nextCursor: items.length === 20 ? String(page + 1) : null };
    },
  };
}

export type WordPressReadyConfig = { credentials: WordPressCredentials; status: 'READY' | 'LIMITED_SCOPE' };

export function resolveWordPressConfig(
  binding: { storeId: string; wordpress?: { website: string; usernameEnv: string; passwordEnv: string } } | null | undefined,
  env: NodeJS.ProcessEnv,
): WordPressReadyConfig | null {
  if (!binding?.wordpress) return null;
  const { website, usernameEnv, passwordEnv } = binding.wordpress;
  const username = env[usernameEnv]?.trim();
  const password = env[passwordEnv]?.trim();
  if (!username || !password) return { credentials: { website, username: '', password: '' }, status: 'LIMITED_SCOPE' };
  return { credentials: { website, username, password }, status: 'READY' };
}
