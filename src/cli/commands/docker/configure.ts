import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerConfigure extends DockerCommand {
  static description = [
    'Change settings of an instance, then recreate it (the data volume stays). Only the given flags change; other lines of its .env are kept.',
    'It has no storage flags yet: the storage of new sites follows FOLIWAKE_STORAGE_* of the instance at each start (the Docker guide says how).',
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker configure --traces jaeger',
    '<%= config.bin %> docker configure --cache varnish --cache-port 8090',
    '<%= config.bin %> docker configure staging --port 8082',
    '<%= config.bin %> docker configure --traces external --otlp-endpoint https://otlp.example.com',
  ];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  static flags = {
    traces: Flags.string({ options: ['none', 'jaeger', 'external'], description: 'traces: none, Jaeger beside the server, or your own OTLP collector' }),
    port: Flags.string({ description: 'port on this computer (the public address follows when it was the default http://localhost:<port>)' }),
    bind: Flags.string({ description: 'address the port is published on (127.0.0.1 or 0.0.0.0)' }),
    'public-origin': Flags.string({ description: 'where browsers and `foliwake login` reach the server' }),
    domain: Flags.string({ description: 'sites at <site>.live.<domain> and <site>.preview.<domain>' }),
    image: Flags.string({ description: 'the image (tag or digest)' }),
    cache: Flags.string({
      options: ['none', 'varnish'],
      description: 'a Varnish in front of the live sites, on a port of its own (none: remove it)',
    }),
    'cache-port': Flags.string({
      description: 'with --cache varnish: its port (default: the first free one from 8090)',
    }),
    'jaeger-store': Flags.string({ options: ['memory', 'badger'], description: 'with --traces jaeger: in memory (default) or on disk for a week' }),
    'jaeger-port': Flags.string({ description: 'with --traces jaeger: the UI port on 127.0.0.1' }),
    'trace-url-template': Flags.string({
      description:
        'with traces to your own collector: its trace page with {traceId} (FOLIWAKE_TRACE_URL_TEMPLATE; "" removes it). With Jaeger the CLI sets it',
    }),
    'otlp-endpoint': Flags.string({ description: 'with --traces external: the OTLP/HTTP endpoint (headers from $OTEL_EXPORTER_OTLP_HEADERS or asked hidden)' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerConfigure);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runConfigure } = await import('../../../docker/update.js');
    process.exitCode = await runConfigure(ctx, instance, {
      traces: flags.traces,
      port: flags.port,
      bind: flags.bind,
      publicOrigin: flags['public-origin'],
      domain: flags.domain,
      image: flags.image,
      jaegerStore: flags['jaeger-store'],
      jaegerPort: flags['jaeger-port'],
      otlpEndpoint: flags['otlp-endpoint'],
      traceUrlTemplate: flags['trace-url-template'],
      cache: flags.cache,
      cachePort: flags['cache-port'],
    });
  }
}
