import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const prod = readFileSync(`${root}docker-compose.prod.yml`, 'utf8');
const dev = readFileSync(`${root}docker-compose.dev.yml`, 'utf8');
function service(source: string, name: string): string {
  const start = source.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`Missing service: ${name}`);
  const rest = source.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
it('passes marketing configuration only to the services that need it and never gives Hermes provider credentials', () => {
  for (const name of ['api', 'worker']) {
    const block = service(prod, name);
    for (const variable of ['MARKETING_EMAIL_MODE', 'MARKETING_EMAIL_API_KEY', 'MARKETING_EMAIL_RECIPIENT_KEY', 'MARKETING_EMAIL_RECIPIENT_KEY_VERSION']) expect(block).toContain(`${variable}:`);
  }
  expect(service(prod, 'api')).toContain('MARKETING_EMAIL_WEBHOOK_SECRET:');
  expect(service(prod, 'worker')).not.toContain('MARKETING_EMAIL_WEBHOOK_SECRET:');
  for (const block of [service(prod, 'web'), service(prod, 'hermes'), service(dev, 'hermes')]) {
    for (const variable of ['MARKETING_EMAIL_API_KEY:', 'MARKETING_EMAIL_RECIPIENT_KEY:', 'GEMINI_API_KEY:', 'DEEPSEEK_API_KEY:']) expect(block).not.toContain(variable);
  }
});
