export declare const REQUEST_SCHEMA_VERSION = "opl-package-app-contribution-request.v1";
export declare const RESPONSE_SCHEMA_VERSION = "opl-package-app-contribution-response.v1";
export declare const DEFAULT_MAX_CONTAINED_BYTES = 1048576;

export declare class AppContributionError extends Error {
  reasonCode: string;
  code: string;
  constructor(message: string, options?: { reasonCode?: string; code?: string });
}

export declare function sha256Bytes(data: Buffer | string): string;
export declare function sha256File(filePath: string): string;
export declare function isWithinDirectory(rootDir: string, targetPath: string): boolean;
export declare function resolveRealDirectory(dirPath: unknown): string | null;
export declare function resolveContainedPath(
  rootDir: string,
  targetPath: string,
  options?: { mustExist?: boolean; disallowRoot?: boolean },
): string | null;
export declare function readContainedJson(
  rootDir: string,
  targetPath: string,
  options?: { maxBytes?: number },
): unknown;
export declare function atomicWriteJson(
  targetPath: string,
  payload: unknown,
  options?: { rootDir?: string | null; mode?: number; indent?: number },
): string;
export declare function resolveWorkspaceRoot(
  input?: Record<string, unknown>,
  options?: { envVar?: string },
):
  | { ok: true; workspaceRoot: string }
  | { ok: false; reason: string; code: string; message: string };
export declare function readStdinJson(): Record<string, unknown>;
export declare function writeJsonStdout(payload: unknown): void;
export declare function readyEnvelope(options: {
  packageId: string;
  data?: Record<string, unknown>;
  summary?: string;
}): Record<string, unknown>;
export declare function unavailableEnvelope(options: {
  packageId: string;
  reason: string;
  code?: string;
}): Record<string, unknown>;
export declare function actionResponseEnvelope(options: {
  packageId: string;
  ref: string;
  ok?: boolean;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  operation?: string;
}): Record<string, unknown>;
export declare function runContributionCli(
  packageId: string,
  handler: (request: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { unavailableReason?: string },
): Promise<number>;
