import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  merchantConfigurationSchema,
  configurationRequestSchema,
  type MerchantConfiguration,
  type MerchantRule,
  type ConfigurationRequest,
} from '@vaarg/shared';
import { normalizeCartAmount } from './cart-effect.js';

type Market = { storeId: string; country: string; language: string; currency: string };
type Binding = Market & { cartLinkId: string };
type Line = {
  id: string;
  quantity: number;
  attributes: { key: string; value: string }[];
  merchandise: {
    id: string;
    product: { id: string };
    price: { amount: string; currencyCode: string };
  };
};
export type ConfiguredLine = {
  merchandiseId: string;
  productId: string;
  quantity: number;
  attributes: { key: string; value: string }[];
  price: { amount: string; currencyCode: string };
};
export function loadMerchantConfiguration(
  raw: string | undefined,
  storeId: string,
): MerchantConfiguration | undefined {
  if (!raw) return undefined;
  try {
    const list = merchantConfigurationSchema.array().max(1000).parse(JSON.parse(raw));
    if (new Set(list.map((m) => m.storeId)).size !== list.length) return undefined;
    return list.find((m) => m.storeId === storeId);
  } catch {
    return undefined;
  } // optional malformed configuration disables this capability
}
export function verifiedRules(
  config: MerchantConfiguration | undefined,
  scope: Market,
  now = Date.now(),
): MerchantRule[] {
  if (!config || config.storeId !== scope.storeId) return [];
  return config.rules.filter(
    (r) =>
      r.verification.state === 'VERIFIED' &&
      Date.parse(r.verification.verifiedAt) <= now &&
      Date.parse(r.verification.expiresAt) > now &&
      r.markets.some(
        (m) =>
          m.country === scope.country &&
          m.language === scope.language &&
          m.currency === scope.currency,
      ),
  );
}
export const ruleDefinition = (rule: MerchantRule) =>
  createHash('sha256').update(JSON.stringify(rule)).digest('hex');
export function resolveConfiguration(
  config: MerchantConfiguration | undefined,
  scope: Market,
  raw: ConfigurationRequest,
  now = Date.now(),
) {
  const request = configurationRequestSchema.parse(raw);
  const rule = verifiedRules(config, scope, now).find(
    (r) => r.id === request.ruleId && r.revision === request.revision,
  );
  if (
    !rule ||
    request.definition !== ruleDefinition(rule) ||
    !rule.eligible.some(
      (e) =>
        e.productId === request.base.productId && e.variantIds.includes(request.base.variantId),
    )
  )
    throw new Error('CONFIGURATION_UNAVAILABLE');
  if (request.base.expectedPrice.currencyCode !== scope.currency)
    throw new Error('CONFIGURATION_UNAVAILABLE');
  if (new Set(request.selections.map((s) => s.slotId)).size !== request.selections.length)
    throw new Error('INVALID_SELECTION');
  const selected = request.selections.map((s) => {
    const slot = rule.slots.find((slot) => slot.id === s.slotId);
    const choice = slot?.choices.find((c) => c.variantId === s.variantId);
    if (!slot || !choice || choice.price.currencyCode !== scope.currency)
      throw new Error('COMPATIBILITY_UNKNOWN');
    return { slot, choice };
  });
  if (
    rule.slots.some((s) => s.required && !selected.some((item) => item.slot.id === s.id)) ||
    !selected.length
  )
    throw new Error('REQUIRED_SELECTION');
  if (rule.engraving) {
    const e = request.engraving;
    const rules = rule.engraving;
    const length = [...(e?.text ?? '')].length;
    if (
      !e ||
      length < rules.minimumLength ||
      length > rules.maximumLength ||
      [...e.text].some((c) => !rules.allowedCharacters.includes(c)) ||
      (rules.fontRequired && !e.font) ||
      (rules.positionRequired && !e.position) ||
      (e.font !== undefined && !rules.fonts.includes(e.font)) ||
      (e.position !== undefined && !rules.positions.includes(e.position))
    )
      throw new Error('ENGRAVING_UNAVAILABLE');
  } else if (request.engraving) throw new Error('ARBITRARY_PERSONALIZATION');
  return { rule, request, selected };
}
export function configurationEngine(config: MerchantConfiguration | undefined, key: Buffer) {
  // Key version is inherited from CART_REFERENCE_KEY; operators retain this key
  // while carts live. Rotating it invalidates old group proofs safely.
  const signingKey = createHmac('sha256', key).update('vaarg-configuration-proof-v1').digest();
  function signature(
    binding: Binding,
    variant: string,
    attributes: { key: string; value: string }[],
  ) {
    return createHmac('sha256', signingKey)
      .update(
        JSON.stringify({
          binding: {
            storeId: binding.storeId,
            country: binding.country,
            language: binding.language,
            currency: binding.currency,
            cartLinkId: binding.cartLinkId,
          },
          variant,
          attributes: attributes
            .filter((a) => a.key !== '_vaarg_signature')
            .map((a) => [a.key, a.value])
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        }),
      )
      .digest('hex');
  }
  function signed(binding: Binding, line: Line) {
    if (new Set(line.attributes.map((a) => a.key)).size !== line.attributes.length) return false;
    const proof = line.attributes.find((a) => a.key === '_vaarg_signature')?.value;
    return Boolean(
      proof &&
      /^[a-f0-9]{64}$/.test(proof) &&
      timingSafeEqual(
        Buffer.from(proof, 'hex'),
        Buffer.from(signature(binding, line.merchandise.id, line.attributes), 'hex'),
      ),
    );
  }
  const values = (line: Line) => Object.fromEntries(line.attributes.map((a) => [a.key, a.value]));
  function plan(
    binding: Binding,
    raw: ConfigurationRequest,
    operationKey: string,
  ): ConfiguredLine[] {
    const { rule, request, selected } = resolveConfiguration(config, binding, raw);
    const group = createHmac('sha256', signingKey)
      .update(`${binding.storeId}:${binding.cartLinkId}:${operationKey}`)
      .digest('hex')
      .slice(0, 32);
    const parts = [
      {
        role: 'base',
        productId: request.base.productId,
        variantId: request.base.variantId,
        units: 1,
        price: request.base.expectedPrice,
      },
      ...selected.map(({ slot, choice }) => ({ role: slot.id, ...choice })),
    ];
    return parts.map((part) => {
      const attributes = [
        { key: '_vaarg_rule', value: rule.id },
        { key: '_vaarg_revision', value: rule.revision },
        { key: '_vaarg_definition', value: ruleDefinition(rule) },
        { key: '_vaarg_group', value: group },
        { key: '_vaarg_role', value: part.role },
      ];
      if (rule.engraving && part.role === rule.engraving.serviceSlotId) {
        const e = request.engraving!;
        const keys = rule.engraving.attributeKeys;
        attributes.push({ key: keys.text, value: e.text });
        if (e.font !== undefined) attributes.push({ key: keys.font, value: e.font });
        if (e.position !== undefined) attributes.push({ key: keys.position, value: e.position });
      }
      attributes.push({
        key: '_vaarg_signature',
        value: signature(binding, part.variantId, attributes),
      });
      return {
        merchandiseId: part.variantId,
        productId: part.productId,
        quantity: request.base.quantity * part.units,
        attributes,
        price: part.price,
      };
    });
  }
  function group(binding: Binding, lines: Line[], line: Line) {
    if (!signed(binding, line)) return [line];
    const id = values(line)._vaarg_group;
    return lines.filter((l) => signed(binding, l) && values(l)._vaarg_group === id);
  }
  function inspect(binding: Binding, lines: Line[]) {
    const result = new Map<
      string,
      {
        ruleId: string;
        revision: string;
        title: string;
        role: string;
        valid: boolean;
        processingDays: { minimum: number; maximum: number };
      }
    >();
    for (const line of lines.filter((l) => l.attributes.length)) {
      const attrs = values(line);
      const members = group(binding, lines, line);
      const rule = verifiedRules(config, binding).find(
        (r) => r.id === attrs._vaarg_rule && r.revision === attrs._vaarg_revision,
      );
      let valid = false;
      if (rule && signed(binding, line))
        try {
          const base = members.find((l) => values(l)._vaarg_role === 'base');
          if (!base || members.filter((l) => values(l)._vaarg_role === 'base').length !== 1)
            throw new Error('MISSING_BASE');
          const service = rule.engraving
            ? members.find((l) => values(l)._vaarg_role === rule.engraving!.serviceSlotId)
            : undefined;
          const serviceAttrs = service ? values(service) : {};
          const keys = rule.engraving?.attributeKeys;
          const request: ConfigurationRequest = {
            ruleId: rule.id,
            revision: rule.revision,
            definition: attrs._vaarg_definition ?? '',
            expectedVersion: 0,
            base: {
              productId: base.merchandise.product.id,
              variantId: base.merchandise.id,
              quantity: base.quantity,
              expectedPrice: base.merchandise.price,
            },
            selections: members
              .filter((l) => l !== base)
              .map((l) => ({ slotId: values(l)._vaarg_role!, variantId: l.merchandise.id })),
            ...(keys
              ? {
                  engraving: {
                    text: serviceAttrs[keys.text] ?? '',
                    ...(serviceAttrs[keys.font] !== undefined
                      ? { font: serviceAttrs[keys.font] }
                      : {}),
                    ...(serviceAttrs[keys.position] !== undefined
                      ? { position: serviceAttrs[keys.position] }
                      : {}),
                  },
                }
              : {}),
          };
          const resolved = resolveConfiguration(config, binding, request);
          for (const member of members) {
            const a = values(member);
            const role = a._vaarg_role;
            if (
              a._vaarg_rule !== rule.id ||
              a._vaarg_revision !== rule.revision ||
              a._vaarg_definition !== ruleDefinition(rule)
            )
              throw new Error('RULE_MISMATCH');
            const choice =
              role === 'base'
                ? undefined
                : resolved.selected.find((s) => s.slot.id === role)?.choice;
            if (
              role !== 'base' &&
              (!choice ||
                member.quantity !== base.quantity * choice.units ||
                member.merchandise.product.id !== choice.productId ||
                member.merchandise.price.currencyCode !== choice.price.currencyCode ||
                normalizeCartAmount(member.merchandise.price.amount) !==
                  normalizeCartAmount(choice.price.amount))
            )
              throw new Error('INCOMPLETE_GROUP');
            const allowed = [
              '_vaarg_rule',
              '_vaarg_revision',
              '_vaarg_definition',
              '_vaarg_group',
              '_vaarg_role',
              '_vaarg_signature',
              ...(role === rule.engraving?.serviceSlotId
                ? Object.values(rule.engraving!.attributeKeys)
                : []),
            ];
            if (member.attributes.some((a) => !allowed.includes(a.key)))
              throw new Error('ARBITRARY_ATTRIBUTE');
          }
          valid = true;
        } catch {
          /* malformed, expired, tampered or incomplete groups cannot checkout */
        }
      result.set(line.id, {
        ruleId: attrs._vaarg_rule ?? '',
        revision: attrs._vaarg_revision ?? '',
        title: rule?.title ?? '',
        role: attrs._vaarg_role ?? '',
        valid,
        processingDays: rule?.processingDays ?? { minimum: 0, maximum: 0 },
      });
    }
    return result;
  }
  return { plan, inspect, group, rules: (scope: Market) => verifiedRules(config, scope) };
}
