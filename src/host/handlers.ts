// RPC handlers for one webview. Kept free of `vscode` imports so the browser
// preview harness (test/preview) can serve the exact same API.
import type { DbSession } from '../core/session';
import type { HostEvent, Methods } from '../shared/protocol';

export type Handlers = { [K in keyof Methods]: (args: Methods[K][0]) => Promise<Methods[K][1]> | Methods[K][1] };

export interface HostEnv {
  fileName: string;
  pageSize(): number;
  emit(e: HostEvent): void;
}

export function createHandlers(s: DbSession, env: HostEnv): Handlers {
  return {
    init: async () => ({ fileName: env.fileName, readonly: s.readonly, tables: await s.schema(), pageSize: env.pageSize() }),
    count: ({ table, filter }) => s.count(table, filter),
    page: ({ table, ...q }) => s.page(table, q),
  };
}

export async function dispatch(h: Handlers, method: string, args: unknown): Promise<unknown> {
  const fn = (h as Record<string, (a: unknown) => unknown>)[method];
  if (!fn) throw new Error(`unknown method ${method}`);
  return fn(args);
}
