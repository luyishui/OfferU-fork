// Minimal deterministic local-file fixtures for companion-style read_file / attachment tools.

import type { SandboxFakes } from "../types.ts";

export interface FakeFilesHandle {
  readonly files: Record<string, string>;
  readFile(path: string): Promise<{ path: string; text: string; truncated: boolean }>;
}

export function createFakeFiles(spec: SandboxFakes["files"] = {}): FakeFilesHandle {
  const files = { ...(spec.files ?? {}) };
  return {
    files,
    async readFile(path: string) {
      if (!(path in files)) throw new Error(`FakeFiles: 找不到文件 ${path}`);
      const text = files[path];
      const truncated = text.length > 20_000;
      return { path, text: truncated ? text.slice(0, 20_000) : text, truncated };
    },
  };
}
