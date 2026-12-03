// Conformance check groups (conformance.ts runKit): descriptor, configuration, Git acquisition and selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolvePluginSource, resolveSources } from './config.js';
import { readSelection, selectSnapshot } from './snapshots.js';
import { validateDescriptor } from './validate.js';

import { type ConformanceKit, asSession, baseOperationContext, isRecord, SESSION_CALLS } from './conformance-kit.js';

/** The descriptor and configuration checks. */
export function configurationChecks({ plugin, fixtures, registry, prepare }: ConformanceKit): void {
  test('descriptor: valid, API 1, declarative settings schema', () => {
    const checked = validateDescriptor(plugin.descriptor);
    assert.ok(checked.ok, checked.ok ? '' : checked.problem);
    assert.equal(plugin.descriptor.apiVersion, 1);
    assert.match(plugin.id, /^[a-z][a-z0-9-]{1,39}$/);
    assert.equal(plugin.descriptor.configSchema.type, 'object');
  });

  test('configuration: invalid settings and unknown keys are refused; validation is pure', async () => {
    const { dir, fixture, source, cleanup } = await prepare();
    try {
      const cases = [
        ...(fixtures.invalidSettings ?? []),
        { settings: { ...fixture.source.settings, unknownConformanceKey: 1 }, why: 'unknown key' },
      ];
      for (const { settings, why } of cases) {
        const resolved = resolveSources([{ ...fixture.source, plugin: plugin.id, settings }], { configDir: dir });
        const outcome = resolved.ok ? resolvePluginSource(resolved.sources[0], registry) : null;
        assert.ok(!resolved.ok || (outcome !== null && !outcome.ok), `settings must be refused: ${why}`);
        // Only what the engine reports (problems, messages) — never the fixture's own input
        // settings.
        const reported = [
          resolved.ok ? null : resolved.problems,
          outcome && !outcome.ok ? { code: outcome.code, message: outcome.message, problems: outcome.problems } : null,
        ];
        if (fixture.secret)
          assert.ok(
            !JSON.stringify(reported).includes(fixture.secret),
            `the refusal of "${why}" must not echo the credential value`,
          );
      }
      const again = [resolvePluginSource(source, registry), resolvePluginSource(source, registry)];
      assert.ok(again[0].ok && again[1].ok);
      assert.deepEqual(again[0].settings, again[1].settings);
    } finally {
      await cleanup();
    }
  });
}

/** Git connectors: without requestRepository the plugin fails closed. */
export function gitFailsClosedCheck({ plugin, registry, prepare }: ConformanceKit): void {
  // Git acquisition draft: the kit's cases for it.
  test('Git acquisition: without requestRepository the plugin fails closed with SOURCE_UNSUPPORTED and never uses op.fetch', async () => {
    const { fixture, source, cleanup } = await prepare();
    try {
      const resolved = resolvePluginSource(source, registry);
      assert.ok(resolved.ok);
      const credentials = Object.fromEntries(
        Object.entries(source.credentials).map(([field, variable]) => [field, fixture.env?.[variable] ?? '']),
      );
      let fetched = 0;
      const spy = async (): Promise<Response> => {
        fetched += 1;
        throw new Error('op.fetch must not be used for the repository');
      };
      const codeOf = (error: unknown): unknown => (isRecord(error) ? error.code : undefined);
      let created: unknown;
      try {
        created = await plugin.plugin.create(resolved.settings, {
          sourceId: source.id,
          credentials,
          logger: { info() {}, warn() {} },
          registerSecret: () => {},
        });
      } catch (error) {
        assert.equal(codeOf(error), 'SOURCE_UNSUPPORTED', 'create() refuses with SOURCE_UNSUPPORTED');
        created = null;
      }
      if (created !== null) {
        const session = asSession(created);
        try {
          const check = await session
            .checkConnection(baseOperationContext(spy))
            .catch((error: unknown) => ({ thrown: codeOf(error) }));
          const refused =
            isRecord(check) &&
            (check.thrown === 'SOURCE_UNSUPPORTED' ||
              (check.ok === false &&
                Array.isArray(check.diagnostics) &&
                check.diagnostics.some((d) => isRecord(d) && d.code === 'SOURCE_UNSUPPORTED')));
          assert.ok(refused, `checkConnection must report SOURCE_UNSUPPORTED: ${JSON.stringify(check)}`);
          await assert.rejects(
            session.beginScan({ kind: 'all' }, baseOperationContext(spy)),
            (error: unknown) => codeOf(error) === 'SOURCE_UNSUPPORTED',
          );
        } finally {
          await session.close();
        }
      }
      assert.equal(fetched, 0, 'op.fetch was never called');
    } finally {
      await cleanup();
    }
  });
}

/** Git connectors: a sync never uses op.fetch. */
export function gitSyncCheck({ prepare }: ConformanceKit): void {
  test('Git acquisition: a sync never uses op.fetch (the engine acquires the repository)', async () => {
    let fetched = 0;
    const spy = async (): Promise<Response> => {
      fetched += 1;
      throw new Error('op.fetch must not be used for the repository');
    };
    const wrap = (value: unknown): unknown => {
      if (!isRecord(value)) return value;
      return new Proxy(value, {
        get(target, key, receiver) {
          const fn: unknown = Reflect.get(target, key, receiver);
          if (typeof key !== 'string' || !SESSION_CALLS.includes(key) || typeof fn !== 'function') return fn;
          return (...args: unknown[]): unknown => {
            const last = args.length - 1;
            if (last >= 0 && isRecord(args[last])) args[last] = { ...args[last], fetch: spy };
            return Reflect.apply(fn, target, args);
          };
        },
      });
    };
    const { sync, cleanup } = await prepare(wrap);
    try {
      const result = await sync();
      assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
      assert.equal(fetched, 0, 'op.fetch was never called');
    } finally {
      await cleanup();
    }
  });
}

/** Budgets, cancellation, a late older job and a configuration change never select. */
export function selectionChecks({ prepare }: ConformanceKit): void {
  test('budgets, time limit and cancellation never select', async () => {
    const { site, source, sync, cleanup } = await prepare();
    try {
      const small = await sync({ limits: { maxItems: 1 } });
      assert.equal(small.status, 'failed');
      assert.equal(small.code, 'SOURCE_LIMIT_EXCEEDED', small.message);
      const controller = new AbortController();
      controller.abort();
      const cancelled = await sync({ signal: controller.signal });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.code, 'SOURCE_CANCELLED', cancelled.message);
      const requests = await sync({ limits: { maxRequests: 1 } });
      assert.equal(requests.code, 'SOURCE_LIMIT_EXCEEDED', requests.message);
      const timed = await sync({ timeoutMs: 0 });
      assert.equal(timed.code, 'SOURCE_LIMIT_EXCEEDED', timed.message);
      assert.equal(await readSelection(site, source.id), null, 'nothing was selected');
    } finally {
      await cleanup();
    }
  });

  test('late older job and configuration change during a job do not select', async () => {
    const { site, source, sync, cleanup } = await prepare();
    try {
      const first = await sync();
      assert.equal(first.status, 'selected');
      assert.ok(first.snapshot);
      const snapshot = first.snapshot;
      const late = await sync({
        hooks: {
          beforeSelect: async ({ sequence }) => {
            const outcome = await selectSnapshot(site, source.id, {
              snapshot,
              configDigest: source.configDigest,
              sequence: sequence + 10,
              currentConfigDigest: source.configDigest,
            });
            assert.equal(outcome.selected, true);
          },
        },
      });
      assert.equal(late.status, 'not-selected');
      assert.equal(late.code, 'SOURCE_SUPERSEDED');
      const kept = await readSelection(site, source.id);
      assert.equal(kept?.sequence, (late.attempt ?? 0) + 10, 'the newer selection stays');
      const changed = await sync({ currentConfigDigest: async () => `sha256:${'0'.repeat(64)}` });
      assert.equal(changed.status, 'not-selected');
      assert.equal(changed.code, 'SOURCE_CONFIG_CHANGED');
      assert.deepEqual(await readSelection(site, source.id), kept);
    } finally {
      await cleanup();
    }
  });
}
