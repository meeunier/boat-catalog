import { Ajv, type ValidateFunction } from 'ajv';
import catalog from './schemas/catalog.v1.schema.json' with { type: 'json' };
import details from './schemas/details.v1.schema.json' with { type: 'json' };
import manifest from './schemas/manifest.v1.schema.json' with { type: 'json' };

export const publicSchemas = {
  'schemas/catalog.v1.schema.json': catalog,
  'schemas/details.v1.schema.json': details,
  'schemas/manifest.v1.schema.json': manifest,
};

const ajv = new Ajv();
const validators: Record<string, ValidateFunction> = {};

export function validatePublicJson(name: keyof typeof publicSchemas | 'changelog', value: unknown): void {
  const schema = name === 'changelog'
    ? { definitions: manifest.definitions, $ref: '#/definitions/changelog' }
    : publicSchemas[name];
  const validator = validators[name] ??= ajv.compile(schema);
  if (!validator(value)) {
    const error = validator.errors?.[0];
    throw new Error(`Public schema ${name} at ${error?.instancePath || '/'}: ${error?.message}`);
  }
}
