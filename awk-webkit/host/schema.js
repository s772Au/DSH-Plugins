/**
 * A self-contained subset of the `@deepseek-ai/schemastery` schema protocol.
 *
 * ## Why this exists
 *
 * The Host exposes a plugin's configuration form only when
 * `entry.fiber.runtime.Config` is a Schemastery schema:
 *
 *     schema(entry) {
 *       const schema = entry.fiber?.runtime?.Config
 *       ...
 *       if (schema === void 0 || ...) return []   // entry is skipped
 *     }
 *
 * `@deepseek-ai/schemastery` is a peer of the Harness, not of this bundle, and a
 * profile-installed bundle does not get the Harness packages on its resolution
 * path. A top-level `import '@deepseek-ai/schemastery'` would therefore make
 * `Config` undefined — and the Settings page would report
 * "Host 尚未提供本插件的配置项" forever.
 *
 * This module implements exactly the surface the Host reads, so the form
 * appears without any external dependency:
 *
 *  - the schema is a *function* whose prototype carries `Symbol.for('schemastery')`;
 *  - `type`, `meta`, `dict`, `inner`, `list` describe the shape;
 *  - `toJSON()` emits the serializable tree (`plainSchema` re-instantiates it);
 *  - `meta.volatile` marks a field as live-editable — `volatileForm()` returns
 *    `undefined` for an object that has no volatile field, which silently hides
 *    the whole entry. Every editable field below is therefore volatile;
 *  - calling the schema resolves a value (`Config(undefined)` → defaults).
 *
 * It is intentionally not a general validator: it validates the value shape it
 * declares, applies defaults, and rejects obvious type mismatches. That is all
 * the settings form needs, and it keeps the bundle dependency-free.
 *
 * @module @local/awk-webkit/host/schema
 */

const kSchema = Symbol.for('schemastery');

/** Marker for "no value supplied". */
const ABSENT = Symbol('absent');

/**
 * Base schema object: a callable function carrying the protocol fields.
 *
 * @param {object} options - `type`, `meta`, and the shape fields.
 * @returns {Function} the schema.
 */
function makeSchema(options) {
  const schema = (data, _options) => resolve(data, schema);
  Object.assign(schema, options);
  schema.meta = { ...(options.meta ?? {}) };
  Object.setPrototypeOf(schema, schemaProto);
  schema.toString = () => `schemastery:${String(schema.type)}`;
  return schema;
}

/** Clone a schema so a modifier never mutates a shared node. */
function cloneSchema(schema) {
  const copy = makeSchema({ type: schema.type, meta: { ...schema.meta } });
  if (schema.dict !== undefined) copy.dict = { ...schema.dict };
  if (schema.inner !== undefined) copy.inner = schema.inner;
  if (schema.list !== undefined) copy.list = [...schema.list];
  if (schema.value !== undefined) copy.value = schema.value;
  return copy;
}

/** The shared prototype: identity, JSON projection, and the chainable modifiers. */
const schemaProto = Object.create(Function.prototype);
schemaProto[kSchema] = true;
/**
 * The Standard Schema interface the Loader and Settings read.
 *
 * `isSchemastery(schema)` tests `schema['~standard'].vendor === 'schemastery'`
 * and the Loader calls `validate` to resolve a row's config, so both must exist
 * or activation throws `Cannot read properties of undefined (reading 'validate')`.
 */
Object.defineProperty(schemaProto, '~standard', {
  get() {
    const schema = this;
    return {
      version: 1,
      vendor: 'schemastery',
      validate(value) {
        try {
          return { value: resolve(value, schema) };
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
        }
      },
    };
  },
});
schemaProto.toJSON = function toJSON() {
  // The real Schemastery serializes as `{ uid, refs }`, where every child is a
  // uid reference into the shared `refs` table. The Host's settings client
  // rebuilds the schema with `new Schema(serialized)`, so this exact shape is
  // required: a plain nested tree would be re-read as an object schema whose
  // fields are malformed, and the form would never leave "loading".
  const refs = {};
  let nextUid = 0;
  const assign = (node) => {
    const uid = nextUid++;
    refs[uid] = null; // reserve the slot before recursing
    const out = { type: node.type, meta: { ...node.meta } };
    if (node.type === 'const') out.value = node.value;
    if (node.dict !== undefined) {
      out.dict = {};
      for (const [key, child] of Object.entries(node.dict)) out.dict[key] = assign(child);
    }
    if (node.inner !== undefined) out.inner = assign(node.inner);
    if (node.list !== undefined) out.list = node.list.map((child) => assign(child));
    refs[uid] = out;
    return uid;
  };
  const rootUid = assign(this);
  return { uid: rootUid, refs };
};
/** Set one `meta` entry, returning a modified copy (never mutates). */
schemaProto.extra = function extra(key, value) {
  const copy = cloneSchema(this);
  copy.meta = { ...copy.meta, [key]: value };
  return copy;
};
schemaProto.default = function withDefault(value) {
  return this.extra('default', value);
};
schemaProto.description = function withDescription(value) {
  return this.extra('description', value);
};
schemaProto.required = function withRequired(value = true) {
  return this.extra('required', value);
};
schemaProto.hidden = function withHidden(value = true) {
  return this.extra('hidden', value);
};
schemaProto.disabled = function withDisabled(value = true) {
  return this.extra('disabled', value);
};
/** Mark a field as live-editable. Without this the Host shows no form at all. */
schemaProto.volatile = function volatile() {
  if (this.meta.volatile) throw new TypeError('volatile schema is already wrapped');
  return this.extra('volatile', true);
};
/** Mark a field as a secret: the Host redacts it and never echoes it back. */
schemaProto.secret = function secret() {
  return this.extra('role', 'secret');
};
/**
 * Set a field's semantic role, e.g. `role('secret')`.
 *
 * `host/index.js` declares its secret fields with `.role('secret')` — the real
 * Schemastery's spelling. Without this method a bundle without `vendor/` died
 * in `buildConfig()` with "role is not a function", taking all three tools down
 * with it; `.secret()` alone was never enough.
 */
schemaProto.role = function role(value) {
  return this.extra('role', value);
};

/**
 * Resolve a value against a schema: apply defaults, check the declared type.
 *
 * @param {unknown} data - raw value.
 * @param {Function} schema - the schema.
 * @returns {unknown} the resolved value.
 */
function resolve(data, schema) {
  const meta = schema.meta ?? {};
  if (schema.type === 'object') {
    // An object default is itself a partial value: real Schemastery still fills
    // every child default around it. Returning `meta.default` verbatim (as the
    // old generic branch did) made `Config(undefined)` under the fallback schema
    // an empty `{}` whenever the operator file was absent.
    if ((data === undefined || data === null) &&
        meta.default !== undefined &&
        (typeof meta.default !== 'object' || meta.default === null || Array.isArray(meta.default))) {
      return meta.default;
    }
    const raw = data === undefined || data === null ? meta.default : data;
    const source = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
    const out = {};
    for (const [key, child] of Object.entries(schema.dict ?? {})) {
      const value = resolve(source[key], child);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (data === undefined || data === null) {
    if (meta.default !== undefined) return meta.default;
    if (schema.type === 'array') return [];
    return undefined;
  }
  switch (schema.type) {
    case 'array': {
      if (!Array.isArray(data)) return [];
      const inner = schema.inner;
      return inner === undefined ? [...data] : data.map((item) => resolve(item, inner));
    }
    case 'string':
      return typeof data === 'string' ? data : String(data);
    case 'number': {
      const n = typeof data === 'number' ? data : Number(data);
      return Number.isFinite(n) ? n : (meta.default ?? 0);
    }
    case 'boolean':
      return typeof data === 'boolean' ? data : Boolean(data);
    case 'const':
      // A const arm only matches its own value. Returning the const
      // unconditionally made every union resolve to its *first* arm, so a
      // `searxng` backend silently became `tavily` under this fallback schema.
      // A mismatch resolves to `undefined`, which the object/array collectors
      // treat as "field absent" and the union loop treats as "arm rejected".
      return data === schema.value ? schema.value : undefined;
    case 'union': {
      const options = schema.list ?? [];
      for (const option of options) {
        try {
          const value = resolve(data, option);
          if (value !== undefined) return value;
        } catch {
          /* try the next arm */
        }
      }
      // No arm matched: fall back to the declared default, never pass the raw
      // value through — an undeclared value reaching the host config is how a
      // typo becomes a silently wrong backend type.
      return meta.default;
    }
    default:
      return data;
  }
}

/** `z.object({...})` */
function object(dict) {
  return makeSchema({ type: 'object', dict: { ...dict } });
}
/** `z.array(inner)` */
function array(inner) {
  return makeSchema({ type: 'array', ...(inner === undefined ? {} : { inner }) });
}
/** `z.string()` */
function string() {
  return makeSchema({ type: 'string' });
}
/** `z.number()` */
function number() {
  return makeSchema({ type: 'number' });
}
/** `z.boolean()` */
function boolean() {
  return makeSchema({ type: 'boolean' });
}
/**
 * `z.union([...])` — a closed set of allowed values.
 *
 * The Host's form renderer reads `meta.default` for the current value and the
 * arm list for the choices; a string arm is enough for an enum-like field.
 *
 * @param {Array<Function>} arms - allowed schemas.
 * @returns {Function} the union schema.
 */
function union(arms) {
  return makeSchema({ type: 'union', list: [...arms] });
}
/** `z.const(value)` — a single allowed value. */
function constant(value) {
  const schema = makeSchema({ type: 'const' });
  schema.value = value;
  schema.meta = { required: true };
  return schema;
}

export const z = {
  object,
  array,
  string,
  number,
  boolean,
  union,
  const: constant,
};

export default z;
