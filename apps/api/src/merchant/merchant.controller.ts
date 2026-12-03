
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Logger,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  registerMerchant,
  verifyMerchantEmail,
  authenticateMerchant,
  validateMerchantSession,
  getMerchantById,
  type Merchant,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';

const registerSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(8).max(200),
  displayName: z.string().trim().min(1).max(200).optional(),
});

const loginSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(1).max(200),
});

const verifyEmailSchema = z.strictObject({
  token: z.string().min(1),
});

@Controller('v1/merchant')
export class MerchantController {
  private readonly logger = new Logger(MerchantController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
  ) {}

  @Post('register')
  @Header('Cache-Control', 'private, no-store')
  async register(@Body() body: unknown) {
    const input = registerSchema.parse(body);
    const db = this.database.getDb();
    const result = await registerMerchant(db, input);
    return { merchantId: result.merchant.merchantId, verificationSent: true };
  }

  @Post('verify-email')
  @Header('Cache-Control', 'private, no-store')
  async verifyEmail(@Body() body: unknown) {
    const input = z.strictObject({ token: z.string().min(1) }).parse(body);
    const db = this.database.getDb();
    await verifyMerchantEmail(db, input.token);
    return { verified: true };
  }

  @Post('login')
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() request: FastifyRequest) {
    const input = z.strictObject({ email: z.string(), password: z.string() }).parse(body);
    const db = this.database.getDb();
    const { merchant, sessionToken } = await authenticateMerchant(db, { email: input.email, password: input.password });
    
    // Set secure cookie
    const isSecure = process.env.NODE_ENV === 'production';
    request.server.setCookie('merchant_session', sessionToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: 8 * 60 * 60, // 8 hours
      path: '/',
    });
    
    return { merchant: { merchantId: merchant.merchantId, email: merchant.email, displayName: merchant.displayName } };
  }

  @Post('logout')
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(200)
  async logout(@Req() request: FastifyRequest) {
    request.server.clearCookie('merchant_session', { path: '/' });
    return { loggedOut: true };
  }

  @Get('me')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(MerchantAuthGuard)
  async me(@Req() request: FastifyRequest) {
    const { merchant } = (request as any).merchantPrincipal;
    return { merchant: { merchantId: merchant.merchantId, email: merchant.email, displayName: merchant.displayName } };
  }
}
