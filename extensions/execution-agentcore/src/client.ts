// The real `AgentCoreClientLike` over the pinned `@aws-sdk/client-bedrock-agentcore` and
// `-control` 3.1169.0. The SDKs are imported on first use, so a process that never routes to
// AgentCore never loads them.
//
// No default credential chain. Each client is built with an explicit `credentials` object (the
// vault values) and an explicit `region`. In the AWS SDK v3 a `credentials` value in the client
// config is used as-is and the default provider (`AWS_ACCESS_KEY_ID`, `AWS_PROFILE`,
// `~/.aws/credentials`, SSO, container and IMDS credentials) is never consulted. The other
// settings the SDK would read from the host env or `~/.aws/config` are pinned too:
// `ignoreConfiguredEndpointUrls` (else `AWS_ENDPOINT_URL*` could send signed requests elsewhere),
// `useFipsEndpoint`, `useDualstackEndpoint`, `maxAttempts`, `retryMode`, `defaultsMode` and
// `userAgentAppId`. Pinned by `__tests__/client.test.ts`, which sets those host env vars and
// checks the signed request. Limitation: the SDK also honours `AWS_CA_BUNDLE`/proxy variables
// through its Node request handler; this adapter does not override them.

import type { AgentCoreClientLike, AgentCoreConnection, AgentCoreRunOpts } from './client-like';
import { outputOfResult, shellCommand } from './map';

type DataSdk = typeof import('@aws-sdk/client-bedrock-agentcore');
type ControlSdk = typeof import('@aws-sdk/client-bedrock-agentcore-control');
type DataConfig = import('@aws-sdk/client-bedrock-agentcore').BedrockAgentCoreClientConfig;

let dataSdk: Promise<DataSdk> | undefined;
let controlSdk: Promise<ControlSdk> | undefined;
const loadData = (): Promise<DataSdk> => {
  dataSdk ??= import('@aws-sdk/client-bedrock-agentcore');
  return dataSdk;
};
const loadControl = (): Promise<ControlSdk> => {
  controlSdk ??= import('@aws-sdk/client-bedrock-agentcore-control');
  return controlSdk;
};

/** Upper bound on `ListCodeInterpreterSessions` pages read in one call. */
const MAX_LIST_PAGES = 100;

/** The SDK settings shared by both clients. */
function sdkConfig(conn: AgentCoreConnection) {
  const { accessKeyId, secretAccessKey, sessionToken } = conn.credentials;
  return {
    region: conn.region,
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken !== undefined ? { sessionToken } : {}),
    },
    ignoreConfiguredEndpointUrls: true,
    useFipsEndpoint: false,
    useDualstackEndpoint: false,
    maxAttempts: 3,
    retryMode: 'standard',
    defaultsMode: 'standard',
    userAgentAppId: 'ethos',
  } as const;
}

/** A stream error member as the Error the provider's `toProviderError` maps by `name`. */
function streamError(name: string, member: { message?: string | undefined } | undefined): Error {
  return Object.assign(new Error(member?.message ?? name), { name });
}

/**
 * `overrides` is for tests only (`requestHandler`): it replaces the HTTP transport, nothing about
 * credentials, region or endpoint resolution.
 */
export function createAgentCoreClient(
  conn: AgentCoreConnection,
  overrides: { requestHandler?: DataConfig['requestHandler'] } = {},
): AgentCoreClientLike {
  const handler =
    overrides.requestHandler !== undefined ? { requestHandler: overrides.requestHandler } : {};
  let data: Promise<InstanceType<DataSdk['BedrockAgentCoreClient']>> | undefined;
  const dataClient = () => {
    data ??= loadData().then(
      ({ BedrockAgentCoreClient }) =>
        new BedrockAgentCoreClient({ ...sdkConfig(conn), ...handler }),
    );
    return data;
  };
  let control: Promise<InstanceType<ControlSdk['BedrockAgentCoreControlClient']>> | undefined;
  const controlClient = () => {
    control ??= loadControl().then(
      ({ BedrockAgentCoreControlClient }) =>
        new BedrockAgentCoreControlClient({ ...sdkConfig(conn), ...handler }),
    );
    return control;
  };
  const id = conn.codeInterpreterId;

  async function run(
    sessionId: string,
    cmd: string,
    o: AgentCoreRunOpts,
  ): Promise<{ exitCode: number }> {
    const sdk = await loadData();
    const client = await dataClient();
    const res = await client.send(
      new sdk.InvokeCodeInterpreterCommand({
        codeInterpreterIdentifier: id,
        sessionId,
        name: 'executeCommand',
        arguments: { command: shellCommand(cmd, o.env, o.cwd) },
      }),
      o.signal ? { abortSignal: o.signal } : {},
    );
    let exitCode: number | undefined;
    for await (const ev of res.stream ?? []) {
      if (ev.result) {
        const out = outputOfResult(ev.result);
        if (out.stdout) o.onStdout(out.stdout);
        if (out.stderr) o.onStderr(out.stderr);
        if (out.exitCode !== undefined) exitCode = out.exitCode;
        continue;
      }
      if (ev.accessDeniedException)
        throw streamError('AccessDeniedException', ev.accessDeniedException);
      if (ev.conflictException) throw streamError('ConflictException', ev.conflictException);
      if (ev.internalServerException) {
        throw streamError('InternalServerException', ev.internalServerException);
      }
      if (ev.resourceNotFoundException) {
        throw streamError('ResourceNotFoundException', ev.resourceNotFoundException);
      }
      if (ev.serviceQuotaExceededException) {
        throw streamError('ServiceQuotaExceededException', ev.serviceQuotaExceededException);
      }
      if (ev.throttlingException) throw streamError('ThrottlingException', ev.throttlingException);
      if (ev.validationException) throw streamError('ValidationException', ev.validationException);
    }
    // The service reported no exit code and no error: a clean finish.
    return { exitCode: exitCode ?? 0 };
  }

  /** The result of one non-streaming tool call: the first `result` event. */
  async function tool(
    sessionId: string,
    name: 'readFiles' | 'writeFiles',
    args: NonNullable<
      ConstructorParameters<DataSdk['InvokeCodeInterpreterCommand']>[0]['arguments']
    >,
  ): Promise<unknown> {
    const sdk = await loadData();
    const client = await dataClient();
    const res = await client.send(
      new sdk.InvokeCodeInterpreterCommand({
        codeInterpreterIdentifier: id,
        sessionId,
        name,
        arguments: args,
      }),
    );
    for await (const ev of res.stream ?? []) {
      if (ev.result) return ev.result;
      if (ev.accessDeniedException)
        throw streamError('AccessDeniedException', ev.accessDeniedException);
      if (ev.resourceNotFoundException) {
        throw streamError('ResourceNotFoundException', ev.resourceNotFoundException);
      }
      if (ev.throttlingException) throw streamError('ThrottlingException', ev.throttlingException);
      if (ev.internalServerException) {
        throw streamError('InternalServerException', ev.internalServerException);
      }
      if (ev.validationException) throw streamError('ValidationException', ev.validationException);
    }
    return undefined;
  }

  return {
    async startSession(o) {
      const sdk = await loadData();
      const client = await dataClient();
      const m = o.mount;
      const config = m
        ? m.kind === 'efs'
          ? { efsConfiguration: { ...pickMount(m) } }
          : { s3FilesConfiguration: { ...pickMount(m) } }
        : undefined;
      return client.send(
        new sdk.StartCodeInterpreterSessionCommand({
          codeInterpreterIdentifier: id,
          name: o.name,
          sessionTimeoutSeconds: o.sessionTimeoutSeconds,
          clientToken: o.clientToken,
          ...(config ? { filesystemConfigurations: [config] } : {}),
        }),
      );
    },
    async stopSession(sessionId) {
      const sdk = await loadData();
      const client = await dataClient();
      await client.send(
        new sdk.StopCodeInterpreterSessionCommand({
          codeInterpreterIdentifier: id,
          sessionId,
        }),
      );
    },
    async getSession(sessionId) {
      const sdk = await loadData();
      const client = await dataClient();
      return client.send(
        new sdk.GetCodeInterpreterSessionCommand({ codeInterpreterIdentifier: id, sessionId }),
      );
    },
    async listSessions(status) {
      const sdk = await loadData();
      const client = await dataClient();
      const out: unknown[] = [];
      let nextToken: string | undefined;
      for (let i = 0; i < MAX_LIST_PAGES; i++) {
        const page = await client.send(
          new sdk.ListCodeInterpreterSessionsCommand({
            codeInterpreterIdentifier: id,
            status,
            maxResults: 100,
            ...(nextToken !== undefined ? { nextToken } : {}),
          }),
        );
        out.push(...(page.items ?? []));
        nextToken = page.nextToken;
        if (nextToken === undefined) break;
      }
      return out;
    },
    run,
    readFile: (sessionId, path) => tool(sessionId, 'readFiles', { paths: [path] }),
    writeFile: (sessionId, path, bytes) =>
      tool(sessionId, 'writeFiles', { content: [{ path, blob: bytes }] }),
    async getInterpreter() {
      const sdk = await loadControl();
      const client = await controlClient();
      return client.send(new sdk.GetCodeInterpreterCommand({ codeInterpreterId: id }));
    },
  };
}

function pickMount(m: { fileSystemArn: string; accessPointArn: string; mountPath: string }) {
  return {
    fileSystemArn: m.fileSystemArn,
    accessPointArn: m.accessPointArn,
    mountPath: m.mountPath,
  };
}
