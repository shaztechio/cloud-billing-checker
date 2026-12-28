/**
 * Zero-dependency JSON Schema Draft 2020-12 validator supporting the subset used
 * by accounts.schema.json ($ref, $defs, type, const, enum, required, properties,
 * additionalProperties, items, minLength, maxLength, pattern, minimum, maximum,
 * exclusiveMinimum, exclusiveMaximum, oneOf, not).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SCHEMA_PATH = join(MODULE_DIR, "..", "accounts.schema.json");

let cachedDefaultSchema = null;

export function loadDefaultSchema() {
  if (!cachedDefaultSchema) {
    cachedDefaultSchema = JSON.parse(readFileSync(DEFAULT_SCHEMA_PATH, "utf8"));
  }
  return cachedDefaultSchema;
}

function resolveRef(ref, rootSchema) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`Unsupported schema $ref: ${ref}`);
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

  let current = rootSchema;
  for (const seg of segments) {
    if (!current || typeof current !== "object" || !(seg in current)) {
      throw new Error(`Unresolvable schema $ref: ${ref}`);
    }
    current = current[seg];
  }
  return current;
}

function getJsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(value, expectedType) {
  if (Array.isArray(expectedType)) {
    return expectedType.some((t) => matchesType(value, t));
  }
  if (expectedType === "integer") {
    return typeof value === "number" && Number.isInteger(value);
  }
  if (expectedType === "number") {
    return typeof value === "number" && Number.isFinite(value);
  }
  return getJsonType(value) === expectedType;
}

function formatPath(path) {
  return path || "<root>";
}

function formatRequiredOnlySet(branches) {
  const names = [];
  for (const branch of branches) {
    if (
      branch &&
      typeof branch === "object" &&
      Array.isArray(branch.required) &&
      branch.required.length === 1 &&
      Object.keys(branch).length === 1
    ) {
      names.push(branch.required[0]);
    } else {
      return null;
    }
  }
  return names;
}

function validateNode(value, rawSchema, rootSchema, path, errors) {
  if (!rawSchema || typeof rawSchema !== "object") return;

  let schema = rawSchema;
  if ("$ref" in rawSchema) {
    const target = resolveRef(rawSchema.$ref, rootSchema);
    const { $ref: _ignored, ...rest } = rawSchema;
    schema = Object.keys(rest).length > 0 ? { ...target, ...rest } : target;
  }

  if ("const" in schema && value !== schema.const) {
    errors.push({
      path: formatPath(path),
      message: `must equal ${JSON.stringify(schema.const)} (got ${JSON.stringify(value)})`,
    });
    return;
  }

  if ("type" in schema && !matchesType(value, schema.type)) {
    errors.push({
      path: formatPath(path),
      message: `expected ${Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type}, got ${getJsonType(value)}`,
    });
    return;
  }

  if ("enum" in schema && !schema.enum.includes(value)) {
    errors.push({
      path: formatPath(path),
      message: `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")} (got ${JSON.stringify(value)})`,
    });
  }

  if (typeof value === "string") {
    if ("minLength" in schema && value.length < schema.minLength) {
      errors.push({
        path: formatPath(path),
        message: `must be at least ${schema.minLength} character(s) long`,
      });
    }
    if ("maxLength" in schema && value.length > schema.maxLength) {
      errors.push({
        path: formatPath(path),
        message: `must be at most ${schema.maxLength} character(s) long`,
      });
    }
    if ("pattern" in schema) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push({
          path: formatPath(path),
          message: `must match pattern ${schema.pattern} (got ${JSON.stringify(value)})`,
        });
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if ("minimum" in schema && value < schema.minimum) {
      errors.push({
        path: formatPath(path),
        message: `must be >= ${schema.minimum} (got ${value})`,
      });
    }
    if ("maximum" in schema && value > schema.maximum) {
      errors.push({
        path: formatPath(path),
        message: `must be <= ${schema.maximum} (got ${value})`,
      });
    }
    if ("exclusiveMinimum" in schema && value <= schema.exclusiveMinimum) {
      errors.push({
        path: formatPath(path),
        message: `must be > ${schema.exclusiveMinimum} (got ${value})`,
      });
    }
    if ("exclusiveMaximum" in schema && value >= schema.exclusiveMaximum) {
      errors.push({
        path: formatPath(path),
        message: `must be < ${schema.exclusiveMaximum} (got ${value})`,
      });
    }
  }

  if (Array.isArray(value)) {
    if ("items" in schema) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, rootSchema, `${path}[${i}]`, errors);
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push({
            path: formatPath(path),
            message: `missing required property "${reqKey}"`,
          });
        }
      }
    }

    const props = schema.properties || {};
    for (const [key, propVal] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (Object.hasOwn(props, key)) {
        validateNode(propVal, props[key], rootSchema, childPath, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: childPath,
          message: `unknown property "${key}" is not allowed`,
        });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(propVal, schema.additionalProperties, rootSchema, childPath, errors);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      const branchErrors = [];
      validateNode(value, branch, rootSchema, path, branchErrors);
      if (branchErrors.length === 0) matches++;
    }
    if (matches !== 1) {
      const reqNames = formatRequiredOnlySet(schema.oneOf);
      if (reqNames) {
        const quoted = reqNames.map((n) => `"${n}"`).join(" or ");
        const detail =
          matches === 0
            ? `must specify ${quoted}`
            : `must specify exactly one of ${quoted}, not multiple`;
        errors.push({ path: formatPath(path), message: detail });
      } else {
        errors.push({
          path: formatPath(path),
          message: `must match exactly one schema in oneOf (matched ${matches})`,
        });
      }
    }
  }

  if ("not" in schema && schema.not && typeof schema.not === "object") {
    const notErrors = [];
    validateNode(value, schema.not, rootSchema, path, notErrors);
    if (notErrors.length === 0) {
      if (Array.isArray(schema.not.required) && Object.keys(schema.not).length === 1) {
        const quoted = schema.not.required.map((n) => `"${n}"`).join(" and ");
        errors.push({
          path: formatPath(path),
          message: `cannot specify both ${quoted}`,
        });
      } else {
        errors.push({
          path: formatPath(path),
          message: "must not match forbidden schema",
        });
      }
    }
  }
}

/**
 * Validate a parsed configuration object against a JSON Schema.
 */
export function validateAgainstSchema(data, schema = loadDefaultSchema()) {
  const errors = [];
  validateNode(data, schema, schema, "", errors);
  return {
    valid: errors.length === 0,
    errors,
  };
}
