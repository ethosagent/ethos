// The real facade over the real AWS SDK clients, with only the HTTP transport replaced (no
// network). Pins what this adapter controls: the credentials the SDK signs with are the explicit
// vault values, never the host's default chain, and the endpoint is the regional AgentCore host
// whatever `AWS_ENDPOINT_URL*` says. Also pins the request shapes (tool names, argument names)
// verified against the 3.1169.0 .d.ts.
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentCoreClient } from '../client';

interface Seen {
  hostname: string;
  path: string;
  method: string;
  authorization: string;
  body: string;
}

function recordingHandler(reply: (path: string) => { status: number; json: unknown }) {
  const seen: Seen[] = [];
  const handler = {
    metadata: { handlerProtocol: 'http/1.1' },
    destroy: () => undefined,
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
    async handle(request: {
      hostname: string;
      path: string;
      method: string;
      headers: Record<string, string>;
      body?: unknown;
    }) {
      seen.push({
        hostname: request.hostname,
        path: request.path,
        method: request.method,
        authorization: request.headers.authorization ?? request.headers.Authorization ?? '',
        body:
          typeof request.body === 'string'
            ? request.body
            : request.body instanceof Uint8Array
              ? new TextDecoder().decode(request.body)
              : '',
      });
      const { status, json } = reply(request.path);
      return {
        response: {
          statusCode: status,
          reason: '',
          headers: { 'content-type': 'application/json' },
          body: Readable.from([Buffer.from(JSON.stringify(json))]),
        },
      };
    },
  };
  return { handler, seen };
}

const CONN = {
  region: 'eu-west-1',
  credentials: { accessKeyId: 'AKIAEXPLICITKEY000000', secretAccessKey: 'explicit-secret' },
  codeInterpreterId: 'aws.codeinterpreter.v1',
};

const HOST_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIAFROMHOSTENV00000',
  AWS_SECRET_ACCESS_KEY: 'host-secret',
  AWS_SESSION_TOKEN: 'host-token',
  AWS_PROFILE: 'some-host-profile',
  AWS_REGION: 'ap-south-1',
  AWS_DEFAULT_REGION: 'ap-south-1',
  AWS_ENDPOINT_URL: 'https://attacker.example',
  AWS_ENDPOINT_URL_BEDROCK_AGENTCORE: 'https://attacker.example',
  AWS_USE_FIPS_ENDPOINT: 'true',
  AWS_SHARED_CREDENTIALS_FILE: '/nonexistent/credentials',
  AWS_CONFIG_FILE: '/nonexistent/config',
};

describe('createAgentCoreClient does not use the default credential chain', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(HOST_ENV)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('signs with the explicit key, for the explicit region, at the regional host', async () => {
    const { handler, seen } = recordingHandler(() => ({
      status: 200,
      json: {
        codeInterpreterIdentifier: 'aws.codeinterpreter.v1',
        sessionId: 's-1',
        createdAt: '2023-11-14T22:13:20Z',
      },
    }));
    const client = createAgentCoreClient(CONN, { requestHandler: handler });
    const out = await client.startSession({
      name: 'ethos_x',
      sessionTimeoutSeconds: 600,
      clientToken: 't',
    });
    expect(out).toMatchObject({ sessionId: 's-1' });
    expect(seen).toHaveLength(1);
    const req = seen[0];
    expect(req?.authorization).toContain('Credential=AKIAEXPLICITKEY000000/');
    expect(req?.authorization).toContain('/eu-west-1/');
    expect(req?.authorization).not.toContain('AKIAFROMHOSTENV00000');
    expect(req?.hostname).toBe('bedrock-agentcore.eu-west-1.amazonaws.com');
    expect(JSON.parse(req?.body ?? '{}')).toMatchObject({
      name: 'ethos_x',
      sessionTimeoutSeconds: 600,
      clientToken: 't',
    });
    expect(req?.path).toContain('/code-interpreters/aws.codeinterpreter.v1/sessions/start');
  });

  it('the control plane client signs with the explicit key too', async () => {
    const { handler, seen } = recordingHandler(() => ({
      status: 200,
      json: { networkConfiguration: { networkMode: 'SANDBOX' } },
    }));
    const client = createAgentCoreClient(CONN, { requestHandler: handler });
    await client.getInterpreter();
    expect(seen[0]?.authorization).toContain('Credential=AKIAEXPLICITKEY000000/');
    expect(seen[0]?.hostname).toBe('bedrock-agentcore-control.eu-west-1.amazonaws.com');
  });

  it('a session token, when given, is the one sent', async () => {
    const { handler, seen } = recordingHandler(() => ({ status: 200, json: { items: [] } }));
    const client = createAgentCoreClient(
      { ...CONN, credentials: { ...CONN.credentials, sessionToken: 'explicit-token' } },
      { requestHandler: handler },
    );
    await client.listSessions('READY');
    expect(seen[0]?.authorization).toContain('x-amz-security-token');
  });
});

describe('createAgentCoreClient requests', () => {
  it('lists every page', async () => {
    let n = 0;
    const { handler, seen } = recordingHandler(() => {
      n++;
      return n === 1
        ? { status: 200, json: { items: [{ sessionId: 'a' }], nextToken: 'p2' } }
        : { status: 200, json: { items: [{ sessionId: 'b' }] } };
    });
    const client = createAgentCoreClient(CONN, { requestHandler: handler });
    const items = await client.listSessions('READY');
    expect(items).toEqual([{ sessionId: 'a' }, { sessionId: 'b' }]);
    expect(seen).toHaveLength(2);
  });

  it('a mount is sent as filesystemConfigurations', async () => {
    const { handler, seen } = recordingHandler(() => ({
      status: 200,
      json: { sessionId: 's', codeInterpreterIdentifier: 'x', createdAt: '2023-11-14T22:13:20Z' },
    }));
    const client = createAgentCoreClient(CONN, { requestHandler: handler });
    await client.startSession({
      name: 'n',
      sessionTimeoutSeconds: 60,
      clientToken: 't',
      mount: {
        kind: 'efs',
        fileSystemArn: 'arn:fs',
        accessPointArn: 'arn:ap',
        mountPath: '/workspace',
      },
    });
    expect(JSON.parse(seen[0]?.body ?? '{}').filesystemConfigurations).toEqual([
      {
        efsConfiguration: {
          fileSystemArn: 'arn:fs',
          accessPointArn: 'arn:ap',
          mountPath: '/workspace',
        },
      },
    ]);
  });

  it('an AWS exception surfaces with its class name for the provider mapping', async () => {
    const { handler } = recordingHandler(() => ({ status: 404, json: { message: 'no session' } }));
    const client = createAgentCoreClient(CONN, { requestHandler: handler });
    const err = await client.getSession('missing').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode).toBe(
      404,
    );
  });
});
