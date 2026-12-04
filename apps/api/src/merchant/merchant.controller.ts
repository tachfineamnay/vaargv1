import { Body, Controller, Header, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import { registerStoreOwner } from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { handle } from './merchant-http.js';

const registerSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(8).max(200),
  displayName: z.string().trim().min(1).max(200).optional(),
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
  defaultMarket: z
    .strictObject({
      country: z.string().length(2).regex(/^[A-Z]{2}$/),
      language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
      currency: z.string().length(3).regex(/^[A-Z]{3}$/),
    })
    .optional(),
});

/**
 * Store registration. Public on purpose: it creates the store, its owner
 * (a regular store-scoped merchant user) and the platform subdomain. The
 * merchant then authenticates on that subdomain through the existing
 * /v1/merchant/auth/login route.
 */
@Controller('v1/merchant')
export class MerchantController {
  constructor(@Inject(DatabaseClient) private readonly database: DatabaseClient) {}

  @Post('register')
  @Header('Cache-Control', 'private, no-store')
  async register(@Body() body: unknown) {
    return handle(async () => {
      const input = registerSchema.parse(body);
      const platformDomain = (process.env.PLATFORM_STORE_DOMAIN ?? '').trim().toLowerCase();
      if (!platformDomain) throw new Error('PLATFORM_STORE_DOMAIN_NOT_CONFIGURED');
      const result = await registerStoreOwner(this.database.getPool(), {
        ...input,
        platformDomain,
      });
      return {
        storeId: result.storeId,
        slug: result.slug,
        host: result.host,
        email: result.email,
      };
    });
  }
}
