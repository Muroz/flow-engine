// The one JSON Schema validator that the app and plugin-check share
// (ADR-0046 clause 4). It imports only Node built-ins (ADR-0046 clause 5), so
// it supports a fixed subset of JSON Schema, plus `uniqueBy`, which JSON
// Schema lacks. To use a new keyword in a schema, add it here first. A `$ref`
// names a loaded file by bare name, optionally followed by `#` and a JSON
// Pointer into that file.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'pattern',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'oneOf',
  '$ref',
  // Not JSON Schema: `"uniqueBy": "id"` rejects an array in which two object
  // items hold the same `id` value.
  'uniqueBy',
]);

// Annotations that change nothing about what a value must look like.
const METADATA = new Set(['$schema', '$id', 'title', 'description']);

const TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);

const SCHEMA_SUFFIX = '.schema.json';

/**
 * Reads every `*.schema.json` file in `dir` and in `dir/primitives/`, keyed by
 * file name. A missing `primitives/` folder counts as empty. Throws when both
 * folders hold a file with the same name, or when a file isn't valid JSON.
 */
export function loadSchemas(dir) {
  const schemas = {};
  for (const folder of [dir, join(dir, 'primitives')]) {
    for (const name of schemaFileNames(folder)) {
      if (Object.hasOwn(schemas, name)) {
        throw new Error(`Two schema files are named ${name}`);
      }
      const file = join(folder, name);
      try {
        schemas[name] = JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        throw new Error(`Can't parse ${file}: ${error.message}`);
      }
    }
  }
  return schemas;
}

function schemaFileNames(folder) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(SCHEMA_SUFFIX))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Reads `version.json` and the schema set of each version it lists from the
 * protocol folder `protocolDir`. Version 0 is `schemas/` with its primitives.
 * Version 1 is the version 0 set with each file in `schemas/v1/` in place of
 * its namesake, plus the version 0 describe as `v0/describe.schema.json`
 * (ADR-0055 clauses 2 and 3). Throws when `version.json` lists a version this
 * function has no set for.
 */
export function loadProtocolSchemas(protocolDir) {
  const { supported } = JSON.parse(readFileSync(join(protocolDir, 'version.json'), 'utf8'));
  const schemasDir = join(protocolDir, 'schemas');
  const v0 = loadSchemas(schemasDir);
  const known = {
    0: v0,
    1: { ...v0, ...loadSchemas(join(schemasDir, 'v1')), 'v0/describe.schema.json': v0['describe.schema.json'] },
  };
  const schemaSets = {};
  for (const version of supported) {
    if (!Object.hasOwn(known, version)) throw new Error(`No schema set for protocol version ${version}`);
    schemaSets[version] = known[version];
  }
  return { supported, schemaSets };
}

/**
 * Builds one validator per version in `supported`, from `schemaSets[version]`,
 * and throws as `createValidator` does, or when a version has no set. Returns
 * `validate(schemaName, value, version)`, which checks `value` against that
 * version's set only (ADR-0055 clause 6). For a `version` not in `supported`,
 * including a missing one, it returns
 * `{ ok: false, error: 'unsupported protocol version' }` without validating.
 */
export function createProtocolValidator(supported, schemaSets) {
  // A Map compares keys with SameValueZero, so the string '1' never matches 1.
  const validators = new Map();
  for (const version of supported) {
    if (!Object.hasOwn(schemaSets, version)) throw new Error(`No schema set for protocol version ${version}`);
    validators.set(version, createValidator(schemaSets[version]));
  }
  return function validate(schemaName, value, version) {
    const check = validators.get(version);
    if (check === undefined) return { ok: false, error: 'unsupported protocol version' };
    const errors = check(schemaName, value);
    return errors.length === 0 ? { ok: true } : { ok: false, error: 'schema mismatch', errors };
  };
}

/**
 * Checks every schema up front and throws on an unsupported keyword, a bad
 * keyword value, a `$ref` to a file not in `schemas` or a pointer that lands
 * on no object, or a `$ref` cycle. Then
 * returns `validate(schemaName, value)`.
 * `validate` returns every mismatch as `{path, message}`, where `path` is a
 * JSON Pointer into `value`. An empty array means the value is valid.
 */
export function createValidator(schemas) {
  const fragments = new Set();
  for (const [name, schema] of Object.entries(schemas)) {
    checkSchema(schema, name, '', schemas, fragments);
  }
  // A pointer may land on a part of a file that the walk from its root never
  // treats as a schema, such as a `properties` map, so check each target too.
  // The loop also visits fragments that these checks add, each once.
  for (const ref of fragments) {
    const [file, pointer] = splitRef(ref);
    checkSchema(resolveRef(schemas, ref), file, pointer, schemas, fragments);
  }
  checkRefCycles(schemas, fragments);

  return function validate(schemaName, value) {
    if (!Object.hasOwn(schemas, schemaName)) {
      throw new Error(`No schema named ${schemaName}`);
    }
    const errors = [];
    validateSchema(schemas, schemas[schemaName], value, '', errors);
    return errors;
  };
}

function checkSchema(schema, file, at, schemas, fragments) {
  const where = `${file}#${at}`;
  if (!isPlainObject(schema)) {
    throw new Error(`${where}: a schema must be an object`);
  }
  for (const [keyword, arg] of Object.entries(schema)) {
    if (METADATA.has(keyword)) continue;
    if (!KEYWORDS.has(keyword)) {
      throw new Error(`${where}: unsupported keyword "${keyword}"`);
    }
    const here = `${at}/${escapePointer(keyword)}`;
    switch (keyword) {
      case 'type':
        if (typeof arg !== 'string' || !TYPES.has(arg)) {
          throw new Error(`${where}: "type" must be one of ${[...TYPES].join(', ')}`);
        }
        break;
      case 'properties':
        if (!isPlainObject(arg)) throw new Error(`${where}: "properties" must be an object`);
        for (const [property, sub] of Object.entries(arg)) {
          checkSchema(sub, file, `${here}/${escapePointer(property)}`, schemas, fragments);
        }
        break;
      case 'required':
        if (!Array.isArray(arg) || !arg.every((item) => typeof item === 'string')) {
          throw new Error(`${where}: "required" must be an array of strings`);
        }
        break;
      case 'additionalProperties':
        if (arg !== false) {
          throw new Error(`${where}: "additionalProperties" may only be false`);
        }
        break;
      case 'items':
        checkSchema(arg, file, here, schemas, fragments);
        break;
      case 'enum':
        if (!Array.isArray(arg)) throw new Error(`${where}: "enum" must be an array`);
        break;
      case 'const':
        break;
      case 'pattern':
        if (typeof arg !== 'string') throw new Error(`${where}: "pattern" must be a string`);
        try {
          new RegExp(arg, 'u');
        } catch (error) {
          throw new Error(`${where}: bad "pattern": ${error.message}`);
        }
        break;
      case 'minItems':
      case 'maxItems':
      case 'minLength':
      case 'maxLength':
        if (!Number.isInteger(arg) || arg < 0) {
          throw new Error(`${where}: "${keyword}" must be a non-negative integer`);
        }
        break;
      case 'minimum':
      case 'maximum':
        if (!Number.isFinite(arg)) {
          throw new Error(`${where}: "${keyword}" must be a number`);
        }
        break;
      case 'oneOf':
        if (!Array.isArray(arg) || arg.length === 0) {
          throw new Error(`${where}: "oneOf" must be a non-empty array`);
        }
        arg.forEach((sub, index) => checkSchema(sub, file, `${here}/${index}`, schemas, fragments));
        break;
      case 'uniqueBy':
        if (typeof arg !== 'string' || arg === '') {
          throw new Error(`${where}: "uniqueBy" must be a non-empty string`);
        }
        break;
      case '$ref':
        if (resolveRef(schemas, arg) === undefined) {
          throw new Error(`${where}: "$ref" names no loaded schema: ${String(arg)}`);
        }
        if (arg.includes('#')) fragments.add(arg);
        break;
    }
  }
}

// A `$ref` chain that returns to its start without stepping into `properties`
// or `items` would make `validate` recurse forever on any value.
function checkRefCycles(schemas, fragments) {
  const done = new Set();
  const visit = (ref, chain) => {
    if (chain.includes(ref)) {
      throw new Error(`$ref cycle: ${[...chain, ref].join(' -> ')}`);
    }
    if (done.has(ref)) return;
    for (const next of sameValueRefs(resolveRef(schemas, ref))) visit(next, [...chain, ref]);
    done.add(ref);
  };
  for (const ref of [...Object.keys(schemas), ...fragments]) visit(ref, []);
}

/**
 * The schema a `$ref` names: a loaded file by bare name, or a part of one as
 * `<file>#<JSON Pointer>`, such as `describe.schema.json#/properties/id` or
 * `thread.schema.json#/properties/messages/items/properties/body/items/oneOf/0`.
 * Returns undefined when the file isn't loaded, a step names a missing key or
 * array index, or the pointer doesn't land on an object.
 */
function resolveRef(schemas, ref) {
  if (typeof ref !== 'string') return undefined;
  const [file, pointer] = splitRef(ref);
  if (!Object.hasOwn(schemas, file)) return undefined;
  if (pointer === '') return schemas[file];
  if (!pointer.startsWith('/')) return undefined;
  let target = schemas[file];
  for (const segment of pointer.slice(1).split('/')) {
    if (Array.isArray(target)) {
      // RFC 6901 array index: no sign and no leading zero.
      if (!/^(0|[1-9][0-9]*)$/.test(segment) || Number(segment) >= target.length) return undefined;
      target = target[Number(segment)];
      continue;
    }
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isPlainObject(target) || !Object.hasOwn(target, key)) return undefined;
    target = target[key];
  }
  return isPlainObject(target) ? target : undefined;
}

function splitRef(ref) {
  const hash = ref.indexOf('#');
  return hash === -1 ? [ref, ''] : [ref.slice(0, hash), ref.slice(hash + 1)];
}

// The `$ref`s that apply to the same value as `schema` itself.
function sameValueRefs(schema) {
  const refs = '$ref' in schema ? [schema.$ref] : [];
  for (const sub of schema.oneOf ?? []) refs.push(...sameValueRefs(sub));
  return refs;
}

function validateSchema(schemas, schema, value, path, errors) {
  const fail = (at, message) => errors.push({ path: at, message });

  if ('type' in schema && !hasType(value, schema.type)) {
    fail(path, `expected ${schema.type}, got ${jsonType(value)}`);
  }
  if ('enum' in schema && !schema.enum.some((option) => deepEqual(option, value))) {
    fail(path, `must be one of ${JSON.stringify(schema.enum)}`);
  }
  if ('const' in schema && !deepEqual(schema.const, value)) {
    fail(path, `must equal ${JSON.stringify(schema.const)}`);
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if ('minLength' in schema && length < schema.minLength) {
      fail(path, `must have at least ${schema.minLength} characters`);
    }
    if ('maxLength' in schema && length > schema.maxLength) {
      fail(path, `must have at most ${schema.maxLength} characters`);
    }
    if ('pattern' in schema && !new RegExp(schema.pattern, 'u').test(value)) {
      fail(path, `must match ${schema.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if ('minimum' in schema && value < schema.minimum) {
      fail(path, `must be at least ${schema.minimum}`);
    }
    if ('maximum' in schema && value > schema.maximum) {
      fail(path, `must be at most ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if ('minItems' in schema && value.length < schema.minItems) {
      fail(path, `must have at least ${schema.minItems} items`);
    }
    if ('maxItems' in schema && value.length > schema.maxItems) {
      fail(path, `must have at most ${schema.maxItems} items`);
    }
    if ('items' in schema) {
      value.forEach((item, index) => {
        validateSchema(schemas, schema.items, item, `${path}/${index}`, errors);
      });
    }
    if ('uniqueBy' in schema) {
      checkUniqueBy(value, schema.uniqueBy, path, fail);
    }
  }

  if (isPlainObject(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail(`${path}/${escapePointer(key)}`, 'is required');
    }
    for (const [key, item] of Object.entries(value)) {
      const at = `${path}/${escapePointer(key)}`;
      if (Object.hasOwn(properties, key)) {
        validateSchema(schemas, properties[key], item, at, errors);
      } else if (schema.additionalProperties === false) {
        fail(at, 'is not allowed');
      }
    }
  }

  if ('oneOf' in schema) {
    const matches = schema.oneOf.filter((sub) => {
      const subErrors = [];
      validateSchema(schemas, sub, value, path, subErrors);
      return subErrors.length === 0;
    }).length;
    if (matches !== 1) {
      fail(path, `must match exactly one oneOf schema, matched ${matches}`);
    }
  }

  if ('$ref' in schema) {
    validateSchema(schemas, resolveRef(schemas, schema.$ref), value, path, errors);
  }
}

// Keys a Map by each value's JSON text, so the check stays linear on a long
// array. Items that aren't objects or lack `key` are skipped.
function checkUniqueBy(items, key, path, fail) {
  const first = new Map();
  items.forEach((item, index) => {
    if (!isPlainObject(item) || !Object.hasOwn(item, key)) return;
    const text = JSON.stringify(item[key]);
    if (first.has(text)) {
      fail(`${path}/${index}/${escapePointer(key)}`, `must be unique, but item ${first.get(text)} has the same value`);
    } else {
      first.set(text, index);
    }
  });
}

function hasType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return Number.isFinite(value);
  return jsonType(value) === type;
}

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
  );
}

// RFC 6901: `~` becomes `~0` and `/` becomes `~1`.
function escapePointer(segment) {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}
