// Can't use real imports in sst.config.ts
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  async app(input) {
    const region: aws.Region = 'us-east-1';

    return {
      name: 'actual-sst',
      removal: input?.stage === 'production' ? 'retain' : 'remove',
      protect: ['production'].includes(input?.stage),
      home: 'aws',
      providers: {
        aws: {
          region,
        },
        'aws-native': {
          version: '1.40.0',
          region,
        },
      },
    };
  },
  async run() {
    const vpc = (await import('./vpc-ipv6')).createDualStackVPC('AppVPC');
    const vpcMapping = {
      id: vpc.vpc.id,
      subnets: vpc.privateSubnets.apply(subnets =>
        subnets.map(subnet => subnet.id),
      ),
    } as const;

    const efs = new sst.aws.Efs('ActualDataDir', {
      vpc: vpcMapping,
    });

    const fs = await import('node:fs');
    const path = await import('node:path');
    const { execFileSync, execSync } = await import('node:child_process');
    const { createRequire } = await import('node:module');

    const requireFromSyncServer = createRequire(
      path.resolve('packages/sync-server/package.json'),
    );

    const runtime = 'nodejs24.x';
    const architecture = 'x86_64';
    const nativeDependencies = ['bcrypt', 'better-sqlite3', 'argon2'];

    // Use the versions installed by Yarn from the repository lockfile
    const nativePackages = nativeDependencies.map(name => {
      const { version } = requireFromSyncServer(`${name}/package.json`);
      return `${name}@${version}`;
    });

    const layerCache = path.join(
      __dirname,
      '../artifacts/CompiledDependencies-src',
    );
    const layerDir = path.join(
      layerCache,
      [runtime, architecture, ...nativePackages].join('-'),
    );

    if (!fs.existsSync(layerDir)) {
      console.log('Installing native dependencies for Lambda...');
      fs.mkdirSync(layerCache, { recursive: true });
      const buildDir = fs.mkdtempSync(path.join(layerCache, 'build-'));
      try {
        // These packages ship Linux x64 prebuilds and can skip install scripts
        execFileSync(
          'docker',
          [
            'run',
            '--rm',
            '--platform=linux/amd64',
            '--entrypoint=/var/lang/bin/npm',
            '-v',
            `${buildDir}:/opt`,
            'public.ecr.aws/lambda/nodejs:24',
            'install',
            '--prefix=/opt/nodejs',
            '--ignore-scripts',
            '--no-save',
            ...nativePackages,
          ],
          { stdio: 'inherit' },
        );
        fs.renameSync(buildDir, layerDir);
      } finally {
        fs.rmSync(buildDir, { recursive: true, force: true });
      }
    }

    const compiledDependencyLayer = new aws.lambda.LayerVersion(
      'CompiledDependencies',
      {
        layerName: `${$app.name}-${$app.stage}-compiled-dependencies`,
        code: $asset(layerDir),
        compatibleRuntimes: [runtime],
        compatibleArchitectures: [architecture],
      },
    );
    const syncServerPackageJson = JSON.parse(
      fs.readFileSync('./packages/sync-server/package.json', 'utf-8'),
    );

    console.log('Building sync-server Lambda handlers...');
    execSync('yarn workspace @actual-app/sync-server build', {
      stdio: 'inherit',
    });

    const functionBase = {
      transform: {
        function: (args: aws.lambda.FunctionArgs) => {
          args.vpcConfig = {
            ...(args.vpcConfig as $util.Input<aws.types.input.lambda.FunctionVpcConfig>),
            ipv6AllowedForDualStack: true,
          };
          return undefined;
        },
      },
      vpc: {
        id: vpc.vpc.id,
        privateSubnets: vpc.privateSubnets.apply(subnets =>
          subnets.map(subnet => subnet.id),
        ),
        securityGroups: $util.output([vpc.securityGroup.id]),
      },
      runtime,
      architecture,
      dev: false as const,
      copyFiles: [
        {
          from: './packages/sync-server/src/sql',
          to: 'sql',
        },
        // Uncomment this if you use a config.json file. DO NOT try to set https stuff there (it won't do anything). HTTPS is handled by CloudFront
        // {
        //   from: './config.json',
        //   to: 'config.json',
        // },
      ],
      layers: [compiledDependencyLayer.arn],
      nodejs: {
        esbuild: { external: nativeDependencies },
      },
      environment: {
        SST_ACTUAL_SYNC_SERVER_NAME: syncServerPackageJson.name,
        SST_ACTUAL_SYNC_SERVER_DESCRIPTION: syncServerPackageJson.description,
        SST_ACTUAL_SYNC_SERVER_VERSION: syncServerPackageJson.version,
        ACTUAL_DATA_DIR: '/mnt/data',
        ACTUAL_CONFIG_PATH: '/config.json',
        SST: 'true',
      },
      volume: {
        efs,
        path: '/mnt/data',
      },
    } satisfies Partial<sst.aws.FunctionArgs>;

    const migrator = new sst.aws.Function('Migrator', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/migrate.handle',
    });
    // // This is how migrations are handled in dev as well
    new aws.lambda.Invocation('MigrationJob', {
      functionName: migrator.name,
      // We need to use the date as input, so that the migration actually runs every time you try to go up
      input: JSON.stringify({
        now: new Date().toISOString(),
      }),
    });

    // Actual needs these headers
    const routerResponseHeaders = new aws.cloudfront.ResponseHeadersPolicy(
      'AppRouterResponseHeaders',
      {
        customHeadersConfig: {
          items: [
            {
              header: 'Cross-Origin-Embedder-Policy',
              override: true,
              value: 'require-corp',
            },
            {
              header: 'Cross-Origin-Opener-Policy',
              override: true,
              value: 'same-origin',
            },
          ],
        },
      },
    );
    const router = new sst.aws.Router('AppRouter', {
      transform: {
        cachePolicy: {},
        cdn: {
          transform: {
            distribution: args => {
              args.defaultCacheBehavior = {
                ...args.defaultCacheBehavior,
                responseHeadersPolicyId: routerResponseHeaders.id,
              };
            },
          },
        },
      },
    });

    new sst.aws.StaticSite('ViteApp', {
      router: { instance: router },
      dev: {
        command: `yarn start:browser`,
      },
      build: {
        command: 'yarn build:browser',
        output: 'packages/desktop-client/build',
      },
      environment: $dev
        ? {
            SST_API_URL: router.url,
          }
        : undefined,
    });
    new sst.aws.Function('SyncFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/sync.handle',
      url: {
        router: { instance: router, path: '/sync' },
      },
    });
    new sst.aws.Function('AccountFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/account.handle',
      url: {
        router: { instance: router, path: '/account' },
      },
    });
    new sst.aws.Function('ApiKeysFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/apiKeys.handle',
      url: {
        router: { instance: router, path: '/api-keys' },
      },
    });
    new sst.aws.Function('GoCardlessFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/gocardless.handle',
      url: {
        router: { instance: router, path: '/gocardless' },
      },
    });
    new sst.aws.Function('SimpleFinFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/simplefin.handle',
      url: {
        router: { instance: router, path: '/simplefin' },
      },
    });
    new sst.aws.Function('PluggyAiFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/pluggyai.handle',
      url: {
        router: { instance: router, path: '/pluggyai' },
      },
    });
    new sst.aws.Function('SecretFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/secret.handle',
      url: {
        router: { instance: router, path: '/secret' },
      },
    });
    new sst.aws.Function('CorsProxyFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/corsProxy.handle',
      url: {
        router: { instance: router, path: '/cors-proxy' },
      },
    });
    new sst.aws.Function('AdminFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/admin.handle',
      url: {
        router: { instance: router, path: '/admin' },
      },
    });
    new sst.aws.Function('OpenIDFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/openid.handle',
      url: {
        router: { instance: router, path: '/openid' },
      },
    });
    new sst.aws.Function('ModeFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/mode.handle',
      url: {
        router: { instance: router, path: '/mode' },
      },
    });
    new sst.aws.Function('InfoFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/info.handle',
      url: {
        router: { instance: router, path: '/info' },
      },
    });
    new sst.aws.Function('HealthFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/health.handle',
      url: {
        router: { instance: router, path: '/health' },
      },
    });
    new sst.aws.Function('MetricsFunction', {
      ...functionBase,
      handler: 'packages/sync-server/build/lambda/metrics.handle',
      url: {
        router: { instance: router, path: '/metrics' },
      },
    });
  },
});
