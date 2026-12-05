import { z } from 'zod';

/**
 * VAARG 08 — extension points.
 *
 * The product scope stays where it is today: commerce providers, the
 * Personal Shopper, the Brand Studio and the Merchant Studio. These
 * registries are the seams a future VAARG OS module plugs into, without
 * changing any behaviour that exists today. Every entry is validated, bounded
 * and free of executable content: an extension is data, never code.
 */

export const extensionKindSchema = z.enum([
  'commerce_provider',
  'brand_template',
  'section_renderer',
  'notification_channel',
]);
export type ExtensionKind = z.infer<typeof extensionKindSchema>;

/** Stable machine identifier (never a display string). */
export const extensionIdSchema = z
  .string()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);

/**
 * An extension declares what it is and which capability it provides. The
 * capability set is closed on purpose: a new module cannot invent an
 * authority, it can only take one of the existing ones.
 */
export const extensionDescriptorSchema = z.strictObject({
  id: extensionIdSchema,
  kind: extensionKindSchema,
  /** The capability this extension provides, from the closed set below. */
  capability: z.enum([
    'catalog_read',
    'cart_write',
    'checkout_prepare',
    'storefront_presentation',
    'storefront_section',
    'merchant_notification',
  ]),
  /** Minimum platform contract version the extension requires. */
  contractVersion: z.number().int().min(1).max(1),
  /** Optional, non-sensitive description shown to operators. */
  description: z.string().max(240).optional(),
});
export type ExtensionDescriptor = z.infer<typeof extensionDescriptorSchema>;

export const extensionRegistrySchema = z.strictObject({
  contractVersion: z.literal(1),
  extensions: z.array(extensionDescriptorSchema).max(100),
});
export type ExtensionRegistry = z.infer<typeof extensionRegistrySchema>;

/**
 * Validate a registry and reject duplicate identifiers or capabilities. A
 * registry that would grant the same capability twice is ambiguous, so it is
 * refused instead of being resolved arbitrarily.
 */
export function parseExtensionRegistry(raw: unknown): ExtensionRegistry {
  const registry = extensionRegistrySchema.parse(raw);
  const ids = new Set<string>();
  const capabilities = new Set<string>();
  for (const extension of registry.extensions) {
    if (ids.has(extension.id)) throw new Error('DUPLICATE_EXTENSION_ID');
    if (capabilities.has(extension.capability)) throw new Error('DUPLICATE_EXTENSION_CAPABILITY');
    ids.add(extension.id);
    capabilities.add(extension.capability);
  }
  return registry;
}
