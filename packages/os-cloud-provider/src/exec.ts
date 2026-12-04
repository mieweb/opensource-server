import { AuthError, type DeployContext } from '@mieweb/deploy-contract';
import { ManagerApiError } from './client.ts';
import { resolveInstanceUrl } from './config.ts';
import { clientFor, type ProviderDeps } from './deploy.ts';

// Declare the optional capability structurally so this provider can also ship
// against versions of deploy-contract that predate exec.
export interface ContainerExecRequest {
  siteId: number;
  containerId: number;
  argv: readonly string[];
}

export interface ContainerExecResult {
  stdout: Uint8Array;
  stderr: Uint8Array;
  exitCode: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

const STREAM_LIMIT = 65536;

function decodeOutput(value: unknown, stream: string): Uint8Array {
  if (typeof value === 'string' && value.length <= 4 * Math.ceil(STREAM_LIMIT / 3)) {
    const bytes = Buffer.from(value, 'base64');
    // Buffer.from silently ignores bad characters and incomplete padding.
    if (bytes.length <= STREAM_LIMIT && bytes.toString('base64') === value) return bytes;
  }
  throw new Error(`Invalid ${stream} in Manager exec response (expected up to ${STREAM_LIMIT} base64-encoded bytes)`);
}

export async function exec(
  ctx: DeployContext,
  request: ContainerExecRequest,
  deps: ProviderDeps,
): Promise<ContainerExecResult> {
  const client = await clientFor(ctx, deps, resolveInstanceUrl(deps.env, ctx.targetConfig));
  ctx.signal.throwIfAborted();
  try {
    const result = await client.call(
      (api) => api.POST('/sites/{siteId}/containers/{id}/exec', {
        params: { path: { siteId: request.siteId, id: request.containerId } },
        body: { argv: [...request.argv] },
      }),
      { preserveForbidden: true },
    );
    if (!result || !Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255
      || typeof result.stdoutTruncated !== 'boolean' || typeof result.stderrTruncated !== 'boolean') {
      throw new Error('Invalid exit status or truncation flags in Manager exec response');
    }
    return {
      stdout: decodeOutput(result.stdout, 'stdout'),
      stderr: decodeOutput(result.stderr, 'stderr'),
      exitCode: result.exitCode,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
    };
  } catch (err) {
    if (err instanceof AuthError) throw err;
    if (err instanceof ManagerApiError && (
      (err.status >= 400 && err.status < 500 && err.status !== 408)
      || err.code === 'exec_unavailable' || err.code === 'exec_timeout'
    )) throw err;
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(`Guest exec outcome unknown. Verify guest state before retrying. ${cause}`, { cause: err });
  }
}
