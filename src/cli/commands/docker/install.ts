import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerInstall extends DockerCommand {
  static summary = 'Install a Foliwake instance in Docker: questions, then pull, start, and the owner\'s sign-in link';

  static description = [
    'An instance is a Compose project on the current Docker engine (docker context / DOCKER_HOST), found ' +
    'again by its dev.foliwake.* labels; no command looks at the current folder.',
    'In a terminal it asks for what the flags leave open; without one it uses the defaults and refuses ' +
    'where there is none (the owner e-mail at a first start). Its settings go to ~/.config/foliwake/docker/<name>/ ' +
    '(compose.yaml, and .env with mode 0600).',
    'Secrets are never flags: the S3 key is asked hidden, or read from FOLIWAKE_STORAGE_ACCESS_KEY_ID ' +
    'and FOLIWAKE_STORAGE_SECRET_ACCESS_KEY in this command\'s environment; OTLP headers likewise from ' +
    'OTEL_EXPORTER_OTLP_HEADERS.',
    'Needs Docker Compose 2.24 or later. A private image needs `docker login ghcr.io` first.',
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker install',
    '<%= config.bin %> docker install staging --port 8081 --owner-email you@example.com --no-interactive',
    '<%= config.bin %> docker install --traces jaeger --jaeger-store badger',
    '<%= config.bin %> docker install --cache varnish',
    'FOLIWAKE_STORAGE_ACCESS_KEY_ID=… FOLIWAKE_STORAGE_SECRET_ACCESS_KEY=… <%= config.bin %> docker install ' +
    'prod --public-origin https://foliwake.example.com --domain example.com --owner-email you@example.com ' +
    '--storage s3 --storage-endpoint https://s3.example.com --no-interactive',
  ];

  static args = {
    name: Args.string({ description: 'instance name (default: foliwake): lowercase letters, digits and dashes; also the Compose project name' }),
  };

  static flags = {
    port: Flags.string({ description: 'port on this computer (default: the first free one from 8080; a taken port is refused, never swapped silently)' }),
    bind: Flags.string({
      description: 'address the port is published on: 127.0.0.1 (this computer only, default) or 0.0.0.0 (everywhere; put HTTPS in front; FOLIWAKE_TRUST_PROXY is then not set)',
    }),
    'public-origin': Flags.string({ description: 'where browsers and `foliwake login` reach the server (default: http://localhost:<port>)' }),
    domain: Flags.string({ description: 'sites at <site>.live.<domain> and <site>.preview.<domain> (default: the public origin\'s host)' }),
    'owner-email': Flags.string({ description: 'the owner account made at the first start (no mail is sent); not needed when the data volume is reused' }),
    storage: Flags.string({
      options: ['volume', 's3'],
      description: 'where sites are kept: the data volume (default) or S3-compatible storage; fixed at the first start',
    }),
    'storage-endpoint': Flags.string({ description: 'with --storage s3: the S3 endpoint (https://…)' }),
    'storage-region': Flags.string({ description: 'with --storage s3: the region (default us-east-1; `auto` on R2)' }),
    'storage-bucket': Flags.string({ description: 'with --storage s3: the bucket name of each site (default foliwake-{org}-{site})' }),
    'storage-create-buckets': Flags.boolean({ allowNo: true, description: 'with --storage s3: the key may create buckets (default yes)' }),
    traces: Flags.string({
      options: ['none', 'jaeger', 'external'],
      description: 'traces: none (default), Jaeger beside the server (UI on 127.0.0.1), or your own OTLP collector',
    }),
    cache: Flags.string({
      options: ['none', 'varnish'],
      description: 'a Varnish in front of the live sites, on a port of its own (default: none)',
    }),
    'cache-port': Flags.string({
      description: 'with --cache varnish: its port (default: the first free one from 8090)',
    }),
    'jaeger-store': Flags.string({ options: ['memory', 'badger'], description: 'with --traces jaeger: keep traces in memory (default) or on disk for a week' }),
    'jaeger-port': Flags.string({ description: 'with --traces jaeger: the UI port on 127.0.0.1 (default: the first free one from 16686)' }),
    'otlp-endpoint': Flags.string({ description: 'with --traces external: the OTLP/HTTP endpoint (headers from $OTEL_EXPORTER_OTLP_HEADERS or asked hidden)' }),
    'trace-url-template': Flags.string({
      description:
        'with --traces external: your collector\'s trace page with {traceId} (FOLIWAKE_TRACE_URL_TEMPLATE), for links from the dashboard and `operation get`',
    }),
    image: Flags.string({ description: 'the image: a tag, digest or local build (default ghcr.io/foliwake/foliwake:main; never asked)' }),
    pull: Flags.string({
      options: ['always', 'missing'],
      description:
        'always (default): pull the image, a failed pull stops the install; missing: use the image if it ' +
        'is on this engine already (a local build), pull only otherwise',
    }),
    open: Flags.boolean({ allowNo: true, description: 'open the owner\'s sign-in link in the browser (default: asked in a terminal, else no)' }),
    yes: Flags.boolean({ description: 'do not ask «Install?» at the end of the questions' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerInstall);
    const ctx = await this.dockerContext(flags.interactive);
    const { runInstall } = await import('../../../docker/install.js');
    process.exitCode = await runInstall(
      ctx,
      {
        name: args.name,
        port: flags.port,
        bind: flags.bind,
        publicOrigin: flags['public-origin'],
        domain: flags.domain,
        ownerEmail: flags['owner-email'],
        storage: flags.storage,
        storageEndpoint: flags['storage-endpoint'],
        storageRegion: flags['storage-region'],
        storageBucket: flags['storage-bucket'],
        storageCreateBuckets: flags['storage-create-buckets'],
        traces: flags.traces,
        jaegerStore: flags['jaeger-store'],
        jaegerPort: flags['jaeger-port'],
        otlpEndpoint: flags['otlp-endpoint'],
        traceUrlTemplate: flags['trace-url-template'],
        image: flags.image,
        cache: flags.cache,
        cachePort: flags['cache-port'],
      },
      { yes: flags.yes, open: flags.open, pull: flags.pull as 'always' | 'missing' | undefined },
    );
  }
}
