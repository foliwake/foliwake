// The settings schema dictionary of the content-source plugin API (contract §4): the declarative
// fields a descriptor's `configSchema` is made of. The engine renders them with its own controls
// and checks settings against them before a plugin sees them.

/** Declarative settings field, a JSON-Schema-compatible subset rendered with engine-owned controls. */
export type Schema = StringSchema | BooleanSchema | IntegerSchema | ArraySchema | ObjectSchema;

export interface StringSchema {
  type: 'string';
  title: string;
  description?: string;
  minLength?: number;
  maxLength?: number;
  enum?: string[];
  pattern?: string;
  /** `server-path`: resolved against the configuration file's directory; `url`: http(s) without credentials. */
  kind?: 'text' | 'server-path' | 'url';
  /** The value a settings form starts with; it must be a valid value. The engine never fills it in. */
  default?: string;
}

export interface BooleanSchema {
  type: 'boolean';
  title: string;
  description?: string;
}

export interface IntegerSchema {
  type: 'integer';
  title: string;
  description?: string;
  minimum?: number;
  maximum?: number;
}

export interface ArraySchema {
  type: 'array';
  title: string;
  description?: string;
  items: Schema;
  maxItems: number;
}

/** Unknown keys are rejected. */
export interface ObjectSchema {
  type: 'object';
  title?: string;
  properties: Record<string, Schema>;
  required?: string[];
}
